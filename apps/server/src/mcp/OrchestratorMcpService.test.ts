import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ScheduledTaskId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  RunAttemptId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isLiveSubagentShell,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpTarget,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpThreadReadView,
  type OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeThread, runEvent, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { type McpInvocationScope, McpInvocationContext } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode, taskPrompt } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Context from "effect/Context";
import * as Path from "effect/Path";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ChiefCards from "../chief/ChiefCards.ts";
import * as ChiefDirectory from "../chief/ChiefDirectory.ts";
import * as ChiefHold from "../chief/ChiefHold.ts";
import * as ChiefRecords from "../chief/ChiefRecords.ts";
import * as ChiefService from "../chief/ChiefService.ts";
import { chief, driver as chiefDriver, server, until } from "../chief/chiefFlow.testkit.ts";
import * as Chief from "../chief/services.ts";
import * as Gate from "../coordinator/AgentMessageGate.ts";
import * as Directory from "../coordinator/CoordinatorDirectory.ts";
import { SwitchSlot, unavailable } from "../coordinator/StopSwitch.ts";
import { ThreadRoleSlot } from "../coordinator/ThreadRole.ts";
import { DriverBudgets } from "../chief/services.ts";
import * as Budgets from "../coordinator/DriverBudgets.ts";
import { readLaunch } from "../coordinator/launchRecord.ts";
import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorGrant } from "../coordinator/CoordinatorGrant.ts";
import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import { DispatchFeedIngest } from "../coordinator/DispatchFeedIngest.ts";
import { StandingOrders } from "../coordinator/StandingOrders.ts";
import { WakeInputs, WakeRules, layer as rulesLayer } from "../coordinator/WakeRules.ts";
import {
  CacheWindowSource,
  WakeDelivery,
  WakeScheduler,
  layer as schedulerLayer,
} from "../coordinator/WakeScheduler.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";

const sharedModelIds = (
  result: OrchestratorMcpCapabilitiesResult,
  instanceId: ProviderInstanceId,
): ReadonlyArray<string> | undefined => {
  const entry = result.providers.find((provider) => provider.providerInstanceId === instanceId);
  if (entry?.modelsSameAs !== undefined) return sharedModelIds(result, entry.modelsSameAs);
  return entry?.models.map((model) => model.id);
};
const decodeSend = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
const decodeThreadReadView = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadView);
const encodeCreatedThreads = Schema.encodeEffect(OrchestratorMcpCreateThreadsResult);
const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:mcp-service-test"),
  label: "MCP Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const makeThreadProjection = (
  id: ThreadId,
  overrides: Partial<Omit<OrchestrationV2ThreadProjection, "thread">> & {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(liveThreadShell(id));
  const { thread: threadOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    thread: { ...base.thread, ...threadOverrides },
  };
};

const makeSubagent = (
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent => ({
  runId: null,
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Task prompt",
  title: null,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: EPOCH,
  ...overrides,
});

const makeRun = (
  overrides: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${overrides.id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly text: string;
  },
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  runId: null,
  nodeId: null,
  role: "assistant",
  attachments: [],
  streaming: false,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
});

const makeContextTransfer = (
  overrides: Partial<OrchestrationV2ContextTransfer> & {
    readonly id: ContextTransferId;
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly sourcePoint: OrchestrationV2ContextTransfer["sourcePoint"];
  },
): OrchestrationV2ContextTransfer => ({
  type: "subagent_result",
  basePoint: null,
  sourceProviderInstanceId: null,
  targetProviderInstanceId: null,
  targetRunId: null,
  status: "consumed",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  consumedAt: EPOCH,
  ...overrides,
});

const makeRuntimeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> & {
    readonly id: RuntimeRequestId;
    readonly nodeId: NodeId;
  },
): OrchestrationV2RuntimeRequest => ({
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("provider-session:test"),
  },
  createdAt: EPOCH,
  resolvedAt: null,
  ...overrides,
});

const makeExecutionNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2ExecutionNode => ({
  runId: null,
  parentNodeId: null,
  rootNodeId: overrides.id,
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: EPOCH,
  completedAt: null,
  ...overrides,
});

const makeProject = (
  overrides: Partial<Project> & {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  },
): Project => ({
  title: overrides.id,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-18T00:00:00.000Z",
  updatedAt: "2026-10-18T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const subagentUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Subagent,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:subagent:${sequence}:${payload.id}`),
    type: "subagent.updated",
    threadId: payload.threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const runCreatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-created:${sequence}:${payload.id}`),
    type: "run.created",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-updated:${sequence}:${payload.id}`),
    type: "run.updated",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runtimeRequestUpdatedEvent = (
  sequence: number,
  threadId: ThreadId,
  payload: OrchestrationV2RuntimeRequest,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:runtime-request:${sequence}:${payload.id}`),
    type: "runtime-request.updated",
    threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const simulatedDispatchError = (command: OrchestrationV2ServerCommand, detail: string) =>
  new Orchestrator.OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: command.type,
    cause: new Error(detail),
  });

const makeShellSnapshot = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 0,
  threads,
  archivedThreads: [],
});

type TestServerSettingsInput = Parameters<typeof ServerSettings.layerTest>[0];

const layerMcpSupportBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-service-support-",
  name: "mcp-service-support",
  environmentDescriptor: defaultEnvDescriptor,
});

type McpSupportBase = Layer.Success<typeof layerMcpSupportBase>;

interface McpServiceOverrides {
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly wrapProviderRegistry?: (
    real: ProviderRegistry.ProviderRegistry["Service"],
  ) => ProviderRegistry.ProviderRegistry["Service"];
  readonly adapterInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapThreadLaunch?: (
    real: ThreadLaunchService.ThreadLaunchService["Service"],
  ) => ThreadLaunchService.ThreadLaunchService["Service"];
  readonly wrapGit?: (
    real: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  readonly wrapProjects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => ScheduledTaskService.ScheduledTaskService["Service"];
}

const layerOrchestratorMcp = (
  overrides: McpServiceOverrides = {},
): Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> => {
  let layer: Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> =
    OrchestratorMcpService.layer;
  if (overrides.settings !== undefined) {
    layer = layer.pipe(
      Layer.provide(ServerSettings.layerTest(overrides.settings).pipe(Layer.orDie)),
    );
  }
  if (overrides.providers !== undefined || overrides.wrapProviderRegistry !== undefined) {
    const base = ProviderRegistryMock.layer(overrides.providers ?? []);
    const providerLayer =
      overrides.wrapProviderRegistry === undefined
        ? base
        : Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, overrides.wrapProviderRegistry),
          ).pipe(Layer.provide(base));
    layer = layer.pipe(Layer.provide(providerLayer));
  }
  if (overrides.adapterInstanceIds !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        ProviderAdapterRegistry.layerFromAdapters(
          overrides.adapterInstanceIds.map((instanceId) => makeStubAdapter(instanceId)),
        ),
      ),
    );
  }
  if (overrides.wrapThreads !== undefined) {
    const wrap = overrides.wrapThreads;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapThreadLaunch !== undefined) {
    const wrap = overrides.wrapThreadLaunch;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(ThreadLaunchService.ThreadLaunchService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapGit !== undefined) {
    const wrap = overrides.wrapGit;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(GitVcsDriver.GitVcsDriver, Effect.map(GitVcsDriver.GitVcsDriver, wrap)),
      ),
    );
  }
  if (overrides.wrapProjects !== undefined) {
    const wrap = overrides.wrapProjects;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapScheduledTasks !== undefined) {
    const wrap = overrides.wrapScheduledTasks;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, wrap),
        ),
      ),
    );
  }
  return layer;
};

const layerIsolatedMcpEnvironment = (options: {
  readonly name: string;
  readonly runtimePolicyOverride?: { readonly cwd?: string };
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly resolveCommit?: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"];
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-${options.name}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest(options.settings ?? {});
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name: options.name,
      ...(options.runtimePolicyOverride === undefined
        ? {}
        : { runtimePolicyOverride: options.runtimePolicyOverride }),
    },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreadsBase = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
    getDescriptor: Effect.succeed(defaultEnvDescriptor),
  });
  const layerPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeerLinks),
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreadsBase),
    Layer.provideMerge(layerAdapters),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerProviders = ProviderRegistryMock.layer(options.providers ?? []);
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, options.wrapThreads),
        );
  const layerRemote =
    options.wrapRemoteDelegation === undefined
      ? Layer.empty
      : Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.gen(function* () {
            const real = yield* RemoteDelegation.RemoteDelegation;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return options.wrapRemoteDelegation!(real, orchestrator);
          }),
        );
  const { resolveCommit } = options;
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(layerProviders),
    Layer.provide(layerAdapters),
    Layer.provide(layerThreads),
    Layer.provide(layerRemote),
    Layer.provide(
      resolveCommit === undefined
        ? Layer.empty
        : Layer.effect(
            GitVcsDriver.GitVcsDriver,
            Effect.map(GitVcsDriver.GitVcsDriver, (git) => ({ ...git, resolveCommit })),
          ),
    ),
    Layer.provideMerge(layerSupport),
    Layer.fresh,
  );
};

it.layer(layerMcpSupportBase)("OrchestratorMcpService", (it) => {
  it.effect("task_status retries with a fresh id after sending the result", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const completedTask = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        childThreadId,
        title: "Merge",
        model: "gpt-5.6-terra",
        status: "completed",
        result: "terminal result",
        completionDelivery: { state: "pending", observedByRunId: null },
      });
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [completedTask],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [
          makeRun({
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
          makeRun({
            id: RunId.make("run:mcp-ack-continuation"),
            threadId: childThreadId,
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          }),
        ],
        contextTransfers: [
          makeContextTransfer({
            id: resultTransferId,
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { threadId: childThreadId, runId: childRunId },
          }),
        ],
        messages: [
          makeMessage({
            id: MessageId.make("message:mcp-ack-result"),
            threadId: childThreadId,
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
        ],
      });
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const unsent = yield* service.taskStatus(scope, taskId);
        assert.equal(unsent.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);

        // The first dispatch fails after the response has already been written.
        const sent = yield* service.taskStatus(
          { ...scope, afterResponseSent: (work) => work },
          taskId,
        );
        assert.equal(sent.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 1);

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const afterSend = yield* Deferred.make<Effect.Effect<void>>();
        const result = yield* service.taskStatus(
          {
            ...scope,
            afterResponseSent: (work) => Deferred.succeed(afterSend, work).pipe(Effect.asVoid),
          },
          taskId,
        );
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 1);
        const acknowledge = yield* Deferred.await(afterSend);
        yield* acknowledge;
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.sync(() => {
                    if (threadId !== parentThreadId) {
                      return hasNestedWork
                        ? {
                            ...childProjection,
                            contextTransfers: [],
                            subagents: [{ ...completedTask, status: "running" as const }],
                          }
                        : childProjection;
                    }
                    const snapshot = hasNestedWork
                      ? {
                          ...parentProjection,
                          subagents: parentProjection.subagents.map((task) => ({
                            ...task,
                            result: null,
                            status: "running" as const,
                          })),
                        }
                      : parentProjection;
                    if (settleAfterTaskRead) {
                      settleAfterTaskRead = false;
                      hasNestedWork = false;
                    }
                    return snapshot;
                  }),
                delegatedWaitState: (_, { subagents }) =>
                  Effect.succeed({ limitedRunIds: new Set(), subagents }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                findAppOwnedTaskThreadId: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(acknowledgementCommandIds, (commandIds) => [
                    ...commandIds,
                    String(command.commandId),
                  ]).pipe(
                    Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
                    Effect.flatMap((attempt) =>
                      attempt === 1
                        ? Effect.fail(
                            simulatedDispatchError(command, "simulated acknowledgement failure"),
                          )
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const baseChildRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({
          id: cutRunId,
          threadId: childThreadId,
          ordinal: 1,
          status: "cancelled",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
        }),
        makeRun({
          id: RunId.make("run:mcp-restart-later"),
          threadId: childThreadId,
          ordinal: 2,
          status: "running",
        }),
      ];
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: baseChildRuns,
      });
      let childRuns: ReadonlyArray<OrchestrationV2Run> = baseChildRuns;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        afterResponseSent: (work) => work,
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        for (const [reason, explanation] of [
          ["limit", "usage limit"],
          ["pinnedLimit", "usage limit"],
          ["pinnedSignedOut", "signed out"],
          ["signedOut", "signed out"],
          ["emptyPool", "no available accounts"],
          ["removedFromPool", "removed from the pool"],
          ["otherLogin", "different account"],
          ["checking", "being checked"],
          ["notAllowedHere", "not allowed"],
          ["kindUnsupported", "not supported"],
          ["modelMissing", "model is unavailable"],
          ["backgroundWork", "background work"],
          ["memoryUnavailable", "memory is unavailable"],
          ["crossingNeedsYes", "needs approval"],
          ["spending", "spending is not allowed"],
        ] as const) {
          childRuns = [
            makeRun({
              id: cutRunId,
              threadId: childThreadId,
              ordinal: 1,
              status: "queued",
              delegatedTaskId: taskId,
              accountWait: { reason, accountKey: null, until: null, canSpendKept: false },
            }),
          ];
          const waiting = yield* service.taskStatus(scope, taskId);
          assert.equal(waiting.workState, "waiting_to_start", reason);
          assert.include(waiting.next ?? "", "Waiting to start", reason);
          assert.include(waiting.next ?? "", explanation, reason);
          assert.include(waiting.next ?? "", "Check task_status", reason);
          assert.notInclude(waiting.next ?? "", "Do not wait", reason);
        }
        const notStarted: Partial<Record<OrchestrationV2Run["status"], string>> = {
          queued: "queued",
          preparing: "starting",
          starting: "starting",
        };
        for (const status of OrchestrationV2RunStatus.literals) {
          childRuns = [
            makeRun({
              id: cutRunId,
              threadId: childThreadId,
              ordinal: 1,
              status,
              delegatedTaskId: taskId,
            }),
          ];
          const read = yield* service.taskStatus(scope, taskId);
          assert.equal(read.workState === "waiting_to_start", status in notStarted, status);
          if (status in notStarted) assert.equal(read.status, notStarted[status], status);
        }
        childRuns = baseChildRuns;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = makeRun({
          id: continuationRunId,
          threadId: childThreadId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        });
        childRuns = [...baseChildRuns, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection
                      : { ...childProjection, runs: childRuns },
                  ),
                delegatedWaitState: (_, { subagents }) =>
                  Effect.succeed({ limitedRunIds: new Set(), subagents }),
                delegatedTaskResultPending: () =>
                  readFails
                    ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
                    : Effect.succeed(awaitsRestart),
                dispatch: () =>
                  Ref.update(dispatched, (count) => count + 1).pipe(Effect.as(emptyDispatchResult)),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [taskA, taskB].map((id) =>
          makeSubagent({
            id,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
          }),
        ),
      });
      const run = (ordinal: number, delegatedTaskId: NodeId) =>
        makeRun({
          id: RunId.make(`run:mcp-report-${ordinal}`),
          threadId: childThreadId,
          ordinal,
          status: "completed",
          delegatedTaskId,
          startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
          completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
        });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The wrapper ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) =>
            makeMessage({
              id: MessageId.make(`message:mcp-report-${ordinal}`),
              threadId: childThreadId,
              runId: runs[ordinal - 1]!.id,
              role: "assistant",
              text,
              createdAt: runs[ordinal - 1]!.completedAt!,
              updatedAt: runs[ordinal - 1]!.completedAt!,
            }),
          ),
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection : childProjection(),
                  ),
                delegatedWaitState: (_, { subagents }) =>
                  Effect.succeed({ limitedRunIds: new Set(), subagents }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      const followupTaskId = NodeId.make("node:mcp-next-peer-followup");
      const remoteTaskId = NodeId.make("node:mcp-next-remote-task");
      let finished = false;
      let firstRun = false;
      let restarted = false;
      let quietFollowup = false;
      let joined = false;
      let remoteDisposed = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeThreadProjection(parentThreadId, {
          subagents: [
            makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending", observedByRunId: null },
            }),
            makeSubagent({
              id: remoteTaskId,
              threadId: parentThreadId,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("environment:mcp-next-box"),
                threadId: ThreadId.make("thread:mcp-next-remote-child"),
                label: "Box",
              },
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "remote done" : null,
              completionDelivery: {
                state: remoteDisposed ? "disposed" : "pending",
                observedByRunId: null,
              },
            }),
            ...(quietFollowup
              ? [
                  makeSubagent({
                    id: followupTaskId,
                    threadId: parentThreadId,
                    childThreadId,
                    model: "gpt-5.6-terra",
                    status: "running",
                    result: null,
                    completionDelivery: { state: "pending", observedByRunId: null },
                  }),
                ]
              : []),
          ],
        });
      const childRun = (): OrchestrationV2Run =>
        makeRun({
          id: RunId.make("run:mcp-next-child"),
          threadId: childThreadId,
          ordinal: 1,
          status: restarted ? "cancelled" : finished && !firstRun ? "completed" : "running",
          // A task's first run is untagged; the child's fork node names the task.
          ...(quietFollowup
            ? { delegatedTaskId: followupTaskId }
            : firstRun
              ? {}
              : { delegatedTaskId: taskId }),
        });
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: {
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          messages: joined
            ? [
                makeMessage({
                  id: MessageId.make("message:mcp-next-steer"),
                  threadId: childThreadId,
                  runId: childRun().id,
                  role: "user",
                  text: "also lint",
                  senderThreadId: parentThreadId,
                }),
              ]
            : [],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  makeRuntimeRequest({
                    id: RuntimeRequestId.make("request:mcp-next"),
                    nodeId: NodeId.make("node:mcp-next-child-root"),
                    kind: "user_input",
                    status: "pending",
                    responseCapability:
                      pendingRequest === "live"
                        ? {
                            type: "live",
                            providerSessionId: ProviderSessionId.make("provider-session:mcp-next"),
                          }
                        : { type: "message" },
                  }),
                ],
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const runningRemote = yield* service.taskStatus(scope, remoteTaskId);
        assert.equal(runningRemote.status, "running");
        assert.equal(runningRemote.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        remoteDisposed = true;
        const disposedRemote = yield* service.taskStatus(scope, remoteTaskId);
        assert.equal(disposedRemote.status, "running");
        assert.notProperty(disposedRemote, "next");
        remoteDisposed = false;
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // After a server restart nothing runs until that question is answered.
        restarted = true;
        const recovered = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(recovered.status, "cancelled");
        assert.isTrue(recovered.timedOut);
        assert.notProperty(recovered, "next");
        restarted = false;
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const completedRemote = yield* service.taskStatus(scope, remoteTaskId);
        assert.equal(completedRemote.status, "completed");
        assert.notProperty(completedRemote, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");

        // A peer-initiated follow-up is tracked quietly and will not wake the parent.
        finished = false;
        quietFollowup = true;
        const quietStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(quietStatus.status, "running");
        assert.notProperty(quietStatus, "next");
        const quietWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(quietWait.timedOut);
        assert.notProperty(quietWait, "next");

        // The parent's steer into it is owed the result, so the wake is promised again.
        joined = true;
        const joinedStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(joinedStatus.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const joinedWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(joinedWait.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        joined = false;
        quietFollowup = false;
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection() : childProjection(),
                  ),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getProjectThreadRecords: () => Effect.succeed(childProjection()),
                waitForThread: () =>
                  Effect.succeed({
                    threadId: childThreadId,
                    run: childRun(),
                    timedOut: !finished || firstRun,
                  }),
                recoveredQuestionPending: () =>
                  Effect.succeed(restarted && pendingRequest === "message"),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make<OrchestrationV2Subagent["status"]>("running");
        const parentProjection = (taskStatus: OrchestrationV2Subagent["status"]) =>
          makeThreadProjection(parentThreadId, {
            subagents: [
              makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                childThreadId,
                model: "gpt-5.6-terra",
                status: taskStatus,
                completionDelivery: { state: "pending", observedByRunId: null },
              }),
            ],
          });
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [
                  makeRun({
                    id: RunId.make("run:mcp-orphan-child"),
                    threadId: childThreadId,
                    ordinal: 1,
                    status: "completed",
                  }),
                ],
        });
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: (threadId) =>
                    threadId === parentThreadId
                      ? Effect.map(Ref.get(status), parentProjection)
                      : Effect.succeed(childProjection),
                  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                  listAppOwnedChildThreadIds: () => Effect.succeed([]),
                  delegatedWaitState: (_, { subagents }) =>
                    Effect.succeed({ limitedRunIds: new Set(), subagents }),
                  delegatedTaskResultPending: () => Effect.succeed(false),
                  stopDelegatedTasks: () => Effect.void,
                  cancelDelegatedTask: ({ command }) =>
                    Ref.update(dispatched, (commands) => [...commands, command]),
                  // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        command.type === "subagent.stop"
                          ? Ref.set(status, "cancelled")
                          : Effect.void,
                      ),
                      Effect.as(emptyDispatchResult),
                    ),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        thread: { runtimeMode: "approval-required", interactionMode: "plan" },
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  const cancelOverRaisedGrandchild = (
    child: {
      readonly raisedDuringStop?: boolean;
      readonly stopParent?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) =>
        makeSubagent({
          id: NodeId.make(id),
          threadId,
          childThreadId: childId,
          model: "gpt-5.6-terra",
          status: settled === undefined ? "running" : "completed",
          result: settled === undefined ? null : "Done.",
          completionDelivery: {
            state: settled === undefined ? "pending" : "delivered",
            observedByRunId: null,
          },
        });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeThreadProjection(parentThreadId, {
            thread: { runtimeMode: "approval-required", interactionMode: "default" },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeThreadProjection(childThreadId, {
            thread: { title: "Child" },
            runs: [
              makeRun({
                id: RunId.make("run:mcp-cancel-grandchild-child"),
                threadId: childThreadId,
                status: "running",
              }),
            ],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [settledThreadId, makeThreadProjection(settledThreadId)],
        [grandchildThreadId, makeThreadProjection(grandchildThreadId)],
      ]);
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error =
          child.stopParent === true
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild-above-modes",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
                .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId, fields, filter) =>
                  ((fields as ReadonlyArray<string>).includes("subagents")
                    ? Ref.update(subagentReads, (reads) => [...reads, filter])
                    : Effect.void
                  ).pipe(Effect.as(projections.get(threadId)!)),
                listAppOwnedChildThreadIds: (threadId) =>
                  Effect.succeed(
                    projections
                      .get(threadId)!
                      .subagents.flatMap((task) =>
                        task.origin === "app_owned" && task.childThreadId !== null
                          ? [task.childThreadId]
                          : [],
                      ),
                  ),
                getThreadShell: (threadId) =>
                  Effect.succeed(
                    threadId === grandchildThreadId && child.raisedDuringStop !== true
                      ? liveThreadShell(threadId)
                      : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as(emptyDispatchResult),
                  ),
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
                stopDelegatedTasks: () =>
                  Effect.gen(function* () {
                    const limit = yield* DispatchModeLimit;
                    if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                      const refusal: DispatchModeRefusal = {
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      };
                      yield* Ref.set(limit.refused, refusal);
                      return yield* new OrchestratorThreadAboveModeLimitError({
                        commandId: CommandId.make("stop-grandchild"),
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      });
                    }
                    yield* Ref.set(stoppedBelow, true);
                  }),
              }),
          }),
        ),
      );
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild(), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService provider resolution", (it) => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in RuCode settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const parentProjection = (
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        }),
      ],
      subagents,
    });

  const childProjection = makeThreadProjection(childThreadId, {
    thread: { title: "Child" },
  });

  it.effect.each([
    { scenario: "priced", costUsd: 0.75, costSource: "modelPriced" },
    { scenario: "with a completion wake", costUsd: 1, costSource: "modelPriced" },
    { scenario: "unpriced continuation", costUsd: null, costSource: "unpriced" },
    { scenario: "without a pricing service", costUsd: null, costSource: "unpriced" },
  ] as const)(
    "task_status sums completed child usage: $scenario",
    ({ scenario, costUsd, costSource }) =>
      Effect.gen(function* () {
        const firstRun = RunId.make("run:usage-initial");
        const continuedRun = RunId.make("run:usage-continuation");
        const unrelatedRun = RunId.make("run:unrelated");
        const wakeRun = RunId.make("run:completion-wake");
        const firstAttempt = RunAttemptId.make("attempt:usage-initial");
        const continuedAttempt = RunAttemptId.make("attempt:usage-continuation");
        const unrelatedAttempt = RunAttemptId.make("attempt:unrelated");
        const wakeAttempt = RunAttemptId.make("attempt:completion-wake");
        const withWake = scenario === "with a completion wake";
        const originalTask = scenario === "without a pricing service";
        const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        const run = (id: RunId, ordinal: number, model: string) => ({
          id,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
          modelSelection: { instanceId: codexInstanceId, model },
        });
        const usageTurn = (
          id: RunAttemptId,
          inputTokens: number,
          cachedInputTokens: number,
          cacheCreationTokens: number,
          outputTokens: number,
          reasoningTokens: number,
        ) => ({
          id: ProviderTurnId.make(id),
          runAttemptId: id,
          tokenUsage: { usedTokens: 55_000, inputTokens: 50_000, outputTokens: 5_000 },
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
        });
        const child = {
          ...childProjection,
          runs: [
            originalTask
              ? run(firstRun, 1, "first-model")
              : { ...run(firstRun, 1, "first-model"), delegatedTaskId: taskId },
            ...(originalTask
              ? []
              : [
                  {
                    ...run(continuedRun, 2, "continuation-model"),
                    delegatedTaskId: taskId,
                    usageLimitContinuationOfRunId: firstRun,
                  },
                ]),
            { ...run(unrelatedRun, 3, "other-model"), delegatedTaskId: NodeId.make("other-task") },
            ...(withWake ? [run(wakeRun, 4, "continuation-model")] : []),
          ],
          messages: withWake
            ? [
                {
                  id: MessageId.make("message:completion-wake"),
                  runId: wakeRun,
                  delegatedCompletion: { parentRunId: continuedRun },
                },
              ]
            : [],
          attempts: [
            { id: firstAttempt, runId: firstRun },
            ...(originalTask ? [] : [{ id: continuedAttempt, runId: continuedRun }]),
            { id: unrelatedAttempt, runId: unrelatedRun },
            ...(withWake ? [{ id: wakeAttempt, runId: wakeRun }] : []),
          ],
          providerTurns: [
            usageTurn(firstAttempt, 120, 40, 10, 30, 7),
            {
              ...usageTurn(continuedAttempt, 80, 20, 5, 10, 3),
              runAttemptId: originalTask ? firstAttempt : continuedAttempt,
              model: "continuation-model",
            },
            usageTurn(unrelatedAttempt, 900, 90, 90, 90, 9),
            ...(withWake ? [usageTurn(wakeAttempt, 30, 5, 2, 4, 1)] : []),
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const parent = parentProjection([
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            status: "completed",
            result: "Done.",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          }),
        ]);
        const pricing =
          scenario === "without a pricing service"
            ? Layer.empty
            : // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- real pricing reads the usage ledger; only the price it returns matters here.
              Layer.mock(UsageService.UsageService)({
                priceTokens: ({ model }) =>
                  Effect.succeed({
                    costUsd:
                      model === "first-model"
                        ? 0.5
                        : scenario === "unpriced continuation"
                          ? 0
                          : 0.25,
                    costSource:
                      model === "first-model" || scenario !== "unpriced continuation"
                        ? "modelPriced"
                        : "unpriced",
                    categoryCostUsd: null,
                    speedPremiumUsd: 0,
                  }),
              });
        const layerService = layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (threadId, fields) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parent
                    : {
                        ...child,
                        attempts: fields.some((field) => field === "attempts")
                          ? child.attempts
                          : [],
                      },
                ),
            }),
          providers: [],
          adapterInstanceIds: [],
        }).pipe(Layer.provide(pricing));
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const expected = {
            status: "complete" as const,
            inputTokens: withWake ? 230 : 200,
            cachedInputTokens: withWake ? 65 : 60,
            cacheCreationTokens: withWake ? 17 : 15,
            outputTokens: withWake ? 44 : 40,
            reasoningTokens: withWake ? 11 : 10,
            costUsd,
            costSource,
            models: ["first-model", "continuation-model"],
            turns: withWake ? 3 : 2,
          };
          const first = yield* service.taskStatus(scope, taskId);
          assert.equal(first.status, "completed");
          assert.deepEqual(first.usage, expected);
          const second = yield* service.taskStatus(scope, taskId);
          assert.deepEqual(second.usage, expected);
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect.each([
    {
      scenario: "usage limit with reset",
      providerFailure: {
        class: "usage_limit",
        message: "Usage limit reached.",
        resetAt: "2026-10-03T12:00:00Z",
      },
      expected: {
        class: "usage_limit",
        message: "Usage limit reached.",
        resetAt: "2026-10-03T12:00:00Z",
      },
    },
    {
      scenario: "usage limit with a null reset",
      providerFailure: { class: "usage_limit", message: "Usage limit reached.", resetAt: null },
      expected: { class: "usage_limit", message: "Usage limit reached." },
    },
    {
      scenario: "usage limit with an omitted reset",
      providerFailure: { class: "usage_limit", message: "Usage limit reached." },
      expected: { class: "usage_limit", message: "Usage limit reached." },
    },
    {
      scenario: "other provider failure",
      providerFailure: {
        class: "provider_error",
        message: "Provider stopped.",
        resetAt: "2026-10-03T12:00:00Z",
      },
      expected: { class: "provider_error", message: "Provider stopped." },
    },
    { scenario: "successful continuation", providerFailure: undefined, expected: null },
  ] as const)(
    "task_status reports usage failures owned by the latest task run: $scenario",
    ({ providerFailure, expected }) =>
      Effect.gen(function* () {
        const initialRunId = RunId.make("run:usage-limit-initial");
        const latestRunId = RunId.make("run:usage-limit-latest");
        const unrelatedRunId = RunId.make("run:usage-limit-unrelated");
        const root = NodeId.make("node:usage-limit-root");
        const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        const run = (id: RunId, ordinal: number, status: "failed" | "completed") => ({
          id,
          ordinal,
          status,
          delegatedTaskId: taskId,
          rootNodeId: root,
          startedAt: now,
          completedAt: now,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        });
        const error = (runId: RunId, ordinal: number, failure: unknown, nodeId = root) => ({
          id: TurnItemId.make(`item:usage-limit:${ordinal}`),
          type: "error",
          runId,
          nodeId,
          status: "failed",
          ordinal,
          updatedAt: now,
          failure,
        });
        const olderFailure = { class: "usage_limit", message: "An earlier usage limit." };
        const status = providerFailure === undefined ? "completed" : "failed";
        const child = {
          ...childProjection,
          runs: [
            run(initialRunId, 1, "failed"),
            { ...run(latestRunId, 2, status), usageLimitContinuationOfRunId: initialRunId },
            { ...run(unrelatedRunId, 3, "failed"), delegatedTaskId: NodeId.make("other-task") },
          ],
          attempts: [],
          turnItems: [
            error(initialRunId, 1, olderFailure),
            error(unrelatedRunId, 5, olderFailure),
            ...(providerFailure === undefined
              ? []
              : [
                  error(latestRunId, 2, olderFailure),
                  error(latestRunId, 4, olderFailure, NodeId.make("node:nested")),
                  error(latestRunId, 3, { ...providerFailure, code: null, retryable: null }),
                ]),
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const parent = parentProjection([
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            status,
            result: "Settled.",
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          }),
        ]);
        const layerService = layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parent
                    : {
                        ...child,
                        turnItems: fields.some((field) => field === "turnItems")
                          ? child.turnItems.filter(
                              (item) =>
                                item.runId !== null && filter?.turnItemRunIds?.includes(item.runId),
                            )
                          : [],
                      },
                ),
            }),
          providers: [],
          adapterInstanceIds: [],
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, taskId);
          assert.equal(result.status, status);
          assert.deepEqual(result.failure, expected);
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect.each(["settled", "unsettled"] as const)(
    "task_status reports an original %s task completed by an untagged usage-limit continuation",
    (state) =>
      Effect.gen(function* () {
        const firstRun = RunId.make("run:original-usage-first");
        const resumedRun = RunId.make("run:original-usage-resumed");
        const followupRun = RunId.make("run:original-usage-followup");
        const firstAttempt = RunAttemptId.make("attempt:original-usage-first");
        const resumedAttempt = RunAttemptId.make("attempt:original-usage-resumed");
        const followupAttempt = RunAttemptId.make("attempt:original-usage-followup");
        const root = NodeId.make("node:original-usage-root");
        const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        const run = (
          id: RunId,
          ordinal: number,
          status: "failed" | "completed",
          model: string,
        ) => ({
          id,
          ordinal,
          status,
          rootNodeId: root,
          startedAt: now,
          completedAt: now,
          modelSelection: { instanceId: codexInstanceId, model },
        });
        const usageTurn = (
          id: RunAttemptId,
          inputTokens: number,
          cachedInputTokens: number,
          cacheCreationTokens: number,
          outputTokens: number,
          reasoningTokens: number,
        ) => ({
          id: ProviderTurnId.make(id),
          runAttemptId: id,
          tokenUsage: { usedTokens: 55_000, inputTokens: 50_000, outputTokens: 5_000 },
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
        });
        const child = {
          ...childProjection,
          runs: [
            run(firstRun, 1, "failed", "first-model"),
            {
              ...run(resumedRun, 2, "completed", "continuation-model"),
              usageLimitContinuationOfRunId: firstRun,
            },
            {
              ...run(followupRun, 3, "completed", "other-model"),
              delegatedTaskId: NodeId.make("other-task"),
            },
          ],
          attempts: [
            { id: firstAttempt, runId: firstRun },
            { id: resumedAttempt, runId: resumedRun },
            { id: followupAttempt, runId: followupRun },
          ],
          providerTurns: [
            usageTurn(firstAttempt, 120, 40, 10, 30, 7),
            usageTurn(resumedAttempt, 80, 20, 5, 10, 3),
            usageTurn(followupAttempt, 900, 90, 90, 90, 9),
          ],
          turnItems: [
            {
              id: TurnItemId.make("item:original-usage-limit"),
              type: "error",
              runId: firstRun,
              nodeId: root,
              status: "failed",
              ordinal: 1,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Usage limit reached.",
                resetAt: "2026-10-03T12:00:00Z",
                code: null,
                retryable: null,
              },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const parent = parentProjection([
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            status: state === "settled" ? "completed" : "running",
            result: state === "settled" ? "Done." : null,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          }),
        ]);
        const layerService = layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (threadId, fields, filter) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parent
                    : {
                        ...child,
                        attempts: fields.some((field) => field === "attempts")
                          ? child.attempts
                          : [],
                        turnItems: fields.some((field) => field === "turnItems")
                          ? child.turnItems.filter(
                              (item) =>
                                item.runId !== null && filter?.turnItemRunIds?.includes(item.runId),
                            )
                          : [],
                      },
                ),
              delegatedTaskResultPending: () => Effect.succeed(false),
            }),
          providers: [],
          adapterInstanceIds: [],
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, taskId);
          assert.equal(result.status, "completed");
          assert.isNull(result.failure);
          assert.deepEqual(result.usage, {
            status: "complete",
            inputTokens: 200,
            cachedInputTokens: 60,
            cacheCreationTokens: 15,
            outputTokens: 40,
            reasoningTokens: 10,
            costUsd: null,
            costSource: "unpriced",
            models: ["first-model", "continuation-model"],
            turns: 2,
          });
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect(
    "task_status keeps an unsettled original task working while a follow-up runs in the same child",
    () =>
      Effect.gen(function* () {
        const firstRun = RunId.make("run:original-working-first");
        const followupRun = RunId.make("run:original-working-followup");
        const root = NodeId.make("node:original-working-root");
        const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        const child = {
          ...childProjection,
          runs: [
            {
              id: firstRun,
              ordinal: 1,
              status: "completed",
              rootNodeId: root,
              startedAt: now,
              completedAt: now,
              modelSelection: { instanceId: codexInstanceId, model: "first-model" },
            },
            {
              id: followupRun,
              ordinal: 2,
              status: "running",
              rootNodeId: root,
              startedAt: now,
              completedAt: null,
              delegatedTaskId: NodeId.make("other-task"),
              modelSelection: { instanceId: codexInstanceId, model: "other-model" },
            },
          ],
          attempts: [],
          providerTurns: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const parent = parentProjection([
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            status: "running",
            result: null,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          }),
        ]);
        const layerService = layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: (threadId) =>
                Effect.succeed(threadId === parentThreadId ? parent : child),
              delegatedTaskResultPending: () => Effect.succeed(false),
            }),
          providers: [],
          adapterInstanceIds: [],
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, taskId);
          assert.equal(result.status, "running");
          assert.equal(result.workState, "working");
          assert.isNull(result.failure);
        }).pipe(Effect.provide(layerService));
      }),
  );

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "thread.metadata-updated",
    "thread.settled",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const stopsRecovery = wake === "thread.metadata-updated" || wake === "thread.settled";
      const eventType = stopsRecovery
        ? wake
        : wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = stopsRecovery || wake.endsWith("completion");
      let watchesEvent = false;
      let ready = false;
      const task = () =>
        makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          model: "gpt-5.4",
          status: ready && terminal && !stopsRecovery ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const childRun = () =>
        makeRun({
          id: childRunId,
          threadId: childThreadId,
          ordinal: 1,
          status: stopsRecovery
            ? "failed"
            : wake === "nested child completion" || (ready && terminal)
              ? "completed"
              : "running",
          startedAt: DateTime.makeUnsafe(0),
          completedAt: stopsRecovery || (ready && terminal) ? DateTime.makeUnsafe(1) : null,
        });
      const pendingRequest = () =>
        makeRuntimeRequest({
          id: RuntimeRequestId.make("request:mcp-wait-answer"),
          nodeId: childRootId,
          kind: wake === "child question" ? "user_input" : "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("provider-session:mcp-wait"),
          },
          createdAt: DateTime.makeUnsafe(0),
        });
      const child = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs: [childRun()],
          subagents:
            wake === "nested child completion" || stopsRecovery
              ? [
                  makeSubagent({
                    id: nestedId,
                    threadId: childThreadId,
                    status: stopsRecovery || ready ? "completed" : "running",
                    ...(stopsRecovery && {
                      completionDelivery: { state: "claimed", observedByRunId: null },
                    }),
                  }),
                ]
              : [],
          nodes: [
            makeExecutionNode({
              id: childRootId,
              threadId: childThreadId,
              runId: childRunId,
            }),
          ],
          runtimeRequests: ready && !terminal ? [pendingRequest()] : [],
        });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, {
            task: "Review the change.",
            target: { model: "gpt-5.4" },
            mode: "wait",
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        assert.isTrue(watchesEvent, `missing subscription to ${eventType}`);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, subagentUpdatedEvent(2, { ...task(), id: nestedId }));
        }
        const wakeEvent: OrchestrationV2StoredEvent = stopsRecovery
          ? {
              sequence: 3,
              commandId: null,
              event: {
                id: EventId.make("event:stop-recovery"),
                type: wake,
                threadId: childThreadId,
                occurredAt: EPOCH,
                payload: child().thread,
              },
            }
          : eventType === "run.updated"
            ? runUpdatedEvent(3, childRun())
            : eventType === "runtime-request.updated"
              ? runtimeRequestUpdatedEvent(3, eventThreadId, pendingRequest())
              : subagentUpdatedEvent(
                  3,
                  wake === "parent completion"
                    ? task()
                    : makeSubagent({
                        id: nestedId,
                        threadId: eventThreadId,
                        status: "completed",
                      }),
                );
        yield* Queue.offer(events, wakeEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, stopsRecovery ? "failed" : "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadRecords: (threadId) =>
                  Effect.sync(() =>
                    threadId === parentThreadId ? parentProjection([task()]) : child(),
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedWaitState: (_, { subagents }) =>
                  Effect.succeed({
                    limitedRunIds: new Set(),
                    subagents: stopsRecovery && ready ? [] : subagents,
                  }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: (input) => {
                  const matches =
                    input?.threadId === eventThreadId && input.eventType === eventType;
                  watchesEvent ||= matches;
                  return Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(matches ? Stream.fromQueue(events) : Stream.never),
                  );
                },
                dispatch: () =>
                  Effect.succeed({
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, task())],
                  }),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("task_status prices a turn under the driver of the provider instance that ran it", () =>
    Effect.gen(function* () {
      const run = RunId.make("run:driver-pricing");
      const attempt = RunAttemptId.make("attempt:driver-pricing");
      const root = NodeId.make("node:driver-pricing-root");
      const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
      const child = {
        ...childProjection,
        runs: [
          {
            id: run,
            ordinal: 1,
            status: "completed",
            rootNodeId: root,
            startedAt: now,
            completedAt: now,
            modelSelection: { instanceId: codexInstanceId, model: "gemini-3-flash-agent" },
          },
        ],
        attempts: [{ id: attempt, runId: run }],
        providerTurns: [
          {
            id: ProviderTurnId.make(attempt),
            runAttemptId: attempt,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: 100,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 10,
              reasoningTokens: 0,
            },
          },
        ],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const parent = parentProjection([
        makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          status: "completed",
          result: "Done.",
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        }),
      ]);
      const drivers: Array<ProviderDriverKind | undefined> = [];
      const layerService = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadRecords: (threadId, fields) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parent
                  : {
                      ...child,
                      attempts: fields.some((field) => field === "attempts") ? child.attempts : [],
                    },
              ),
          }),
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
          }),
        ],
        adapterInstanceIds: [],
      }).pipe(
        Layer.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- real pricing reads the usage ledger; only the driver it is asked about matters here.
          Layer.mock(UsageService.UsageService)({
            priceTokens: ({ driver }) => {
              drivers.push(driver);
              return Effect.succeed({
                costUsd: 0.25,
                costSource: "modelPriced",
                categoryCostUsd: null,
                speedPremiumUsd: 0,
              });
            },
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.usage?.costUsd, 0.25);
        assert.deepEqual(drivers, [ProviderDriverKind.make("antigravity")]);
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: codexInstanceId,
        childThreadId,
        model: "gpt-5.4",
        status: "running",
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, {
            task: "Review the change.",
            target: { model: "gpt-5.4" },
            mode: "wait",
            ...budget,
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        if (scenario.timeoutMs === undefined) {
          yield* service.waitForThread(scope, { threadId: parentThreadId });
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
        } else {
          const overCap = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: scenario.timeoutMs })
            .pipe(Effect.flip);
          assert.equal(overCap.code, "invalid_request");
          assert.include(overCap.message, "45000");
          const nonPositive = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: 0 })
            .pipe(Effect.flip);
          assert.equal(nonPositive.code, "invalid_request");
          assert.include(nonPositive.message, "45000");
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), []);

          yield* service.waitForThread(scope, {
            threadId: parentThreadId,
            timeoutMs: scenario.budgetMs,
          });
          // Older linked peers still send 50 s slices and stay compatible.
          yield* service.waitForThread(
            {
              ...scope,
              thread: undefined,
              client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
            },
            { threadId: parentThreadId, timeoutMs: 50_000 },
          );
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [
            scenario.budgetMs,
            scenario.budgetMs,
          ]);
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getProjectThreadRecords: (input) =>
                  Effect.succeed(
                    input.threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedWaitState: (_, { subagents }) =>
                  Effect.succeed({ limitedRunIds: new Set(), subagents }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: () =>
                  Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  ),
                waitForThread: (input) =>
                  Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
                    Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("keeps a secret request pending for its ten-minute default", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(600_000 - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                    Effect.andThen(Deferred.succeed(pending, undefined)),
                    Effect.as(emptyDispatchResult),
                  );
                },
              }),
          }),
        ),
      );
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Ref.get(runId).pipe(
                    Effect.map((id) => {
                      const projection = parentProjection([]);
                      return {
                        ...projection,
                        runs: projection.runs.map((run) => ({ ...run, id })),
                      };
                    }),
                  ),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return (
                    command.secretStatus === "pending"
                      ? Queue.offer(pending, {
                          commandId: command.commandId,
                          turnItemId: command.turnItemId,
                        })
                      : Effect.void
                  ).pipe(Effect.as(emptyDispatchResult));
                },
              }),
          }),
        ),
      );
    }),
  );

  it.effect("advertises a failing provider's message without the server it calls", () =>
    Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { providers } = yield* service.capabilities(scope);
      assert.deepEqual(providers[0]!.constraints, [
        "Couldn't reach [address]: ECONNREFUSED [address] for [address].",
      ]);
    }).pipe(
      Effect.provide(
        layerOrchestratorMcp({
          providers: [
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              status: "error",
              auth: { status: "unknown", endpoint: "https://llm.internal.example" },
              message:
                "Couldn't reach http://10.0.0.8:4096/v1: ECONNREFUSED 127.0.0.1:4096 for llm.internal.example.",
            },
          ],
          adapterInstanceIds: [codexInstanceId],
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadRecords: () => Effect.succeed(parentProjection([])),
            }),
        }),
      ),
    ),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          const listedSlugs = (provider: ServerProvider) =>
            provider.enabled ? provider.models.map((model) => model.slug) : [];
          for (const provider of providers) {
            assert.deepEqual(
              sharedModelIds(capabilities, provider.instanceId),
              listedSlugs(provider),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(sharedModelIds(refreshed, provider.instanceId), listedSlugs(provider));
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("pi")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: true,
                  },
                  [ProviderInstanceId.make("acpRegistry")]: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    enabled: true,
                  },
                  [antigravityInstanceId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
                  },
                },
              },
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  getProviders: Effect.sync(() => providers),
                }),
              adapterInstanceIds: [
                codexInstanceId,
                projectDisabledInstanceId,
                ProviderInstanceId.make("claudeAgent"),
                ProviderInstanceId.make("pi"),
                ProviderInstanceId.make("acpRegistry"),
                antigravityInstanceId,
                disabledAntigravityInstanceId,
              ],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: () => Effect.succeed(parentProjection([])),
                }),
            }),
          ),
        );
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                  promptInjectedValues: ["ultrathink"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) =>
            model(slug, {
              isLegacy: slug === "oc/m03",
              ...(slug === "oc/m10" ? { aliases: ["oc/m10-previous"] } : {}),
            }),
          ),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    it.effect("lists one model list for instances of a driver that offer the same models", () =>
      Effect.gen(function* () {
        const claude = {
          ...providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
          }),
          models: [model("opus"), model("sonnet")],
        };
        const second = { ...claude, instanceId: ProviderInstanceId.make("claude-second") };
        // Another driver with the same ids keeps its own list.
        const other = { ...claude, ...catalog[0]!, models: claude.models };
        const capabilities = yield* capabilitiesWith(undefined, [claude, other, second]);
        const [first, different, repeat] = capabilities.providers;
        assert.deepEqual(
          first!.models.map((entry) => entry.id),
          ["opus", "sonnet"],
        );
        assert.isUndefined(first!.modelsSameAs);
        assert.isUndefined(different!.modelsSameAs);
        assert.strictEqual(repeat!.modelsSameAs, claude.instanceId);
        assert.deepEqual(repeat!.models, []);
        // A reader that does not know `modelsSameAs` must still see that models were left out.
        assert.strictEqual(repeat!.omittedModels, 2);
      }),
    );

    it.effect("lists a disabled instance with its constraint and no models", () =>
      Effect.gen(function* () {
        const [codex, opencode] = catalog;
        const capabilities = yield* capabilitiesWith(undefined, [
          codex!,
          { ...opencode!, enabled: false },
        ]);
        const disabled = capabilities.providers[1]!;
        assert.strictEqual(disabled.providerInstanceId, opencodeInstanceId);
        assert.deepEqual(disabled.constraints, ["Provider instance is disabled."]);
        assert.isFalse(disabled.canRunChildTask);
        assert.deepEqual(disabled.models, []);
        // All but the one the preferences hide.
        assert.strictEqual(disabled.omittedModels, opencode!.models.length - 1);
        assert.isAbove(capabilities.providers[0]!.models.length, 0);
      }),
    );

    it.effect("lists the models of an instance that only the caller's project disables", () =>
      Effect.gen(function* () {
        const [codex] = catalog;
        const elsewhere = { ...codex!, instanceId: ProviderInstanceId.make("codex-elsewhere") };
        const capabilities = yield* capabilitiesWith(undefined, [elsewhere]);
        const listed = capabilities.providers[0]!;
        assert.include(listed.constraints, "Provider instance is disabled.");
        assert.isAbove(listed.models.length, 0);
      }),
    );

    const capabilitiesWith = (search?: string, providers = catalog) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              favorites: [
                { provider: codexInstanceId, model: "gpt-4" },
                { provider: opencodeInstanceId, model: "oc/m10-previous" },
              ],
              providerModelPreferences: {
                [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
              },
            },
            providers,
            adapterInstanceIds: [codexInstanceId, opencodeInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                  ),
              }),
          }),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    // The test clock reads 1970-01-01T00:00; a window at 100% limits its instance until it resets.
    it.effect.each([
      {
        name: "one exhausted window",
        windows: [{ usedPercent: 100, resetsAt: "1970-01-01T01:30:00.000Z" }],
        limitedUntil: "1970-01-01T01:30:00.000Z",
      },
      {
        name: "no exhausted window",
        windows: [{ usedPercent: 99, resetsAt: "1970-01-01T01:30:00.000Z" }],
        limitedUntil: null,
      },
      {
        name: "an exhausted window that already reset",
        windows: [{ usedPercent: 100, resetsAt: "1969-12-31T23:59:00.000Z" }],
        limitedUntil: null,
      },
    ])("reports limitedUntil for $name", ({ windows, limitedUntil }) =>
      Effect.gen(function* () {
        const [codex, opencode] = catalog;
        const capabilities = yield* capabilitiesWith(undefined, [
          {
            ...codex!,
            usageLimits: {
              checkedAt: "1969-12-31T23:55:00.000Z",
              windows: windows.map((window) => ({
                id: "session",
                kind: "session" as const,
                label: "5h",
                ...window,
              })),
            },
          },
          opencode!,
        ]);

        assert.deepEqual(
          capabilities.providers.map((provider) => [
            provider.providerInstanceId,
            provider.limitedUntil,
          ]),
          [
            [codexInstanceId, limitedUntil],
            [opencodeInstanceId, null],
          ],
        );
      }),
    );

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("search matches accents written precomposed or with combining marks", () =>
      Effect.gen(function* () {
        // The name is decomposed (NFD); searches arrive in either form, or as an unaccented prefix.
        const [codex, opencode] = catalog;
        const providers = [
          { ...codex!, models: [...codex!.models, model("gpt-7", { name: "Cafe\u0301" })] },
          opencode!,
        ];
        for (const search of ["cafe", "caf\u00e9", "CAFE\u0301"]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search, providers))[0], {
            id: codexInstanceId,
            models: ["gpt-7"],
            omitted: 0,
          });
        }
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: museInstanceId,
          driver: ProviderDriverKind.make("muse"),
          model,
          status: "running",
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                provider(availability === "already advertised" ? model : "muse-spark-1.3"),
              ],
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshedInstances.push(instanceId);
                      return [
                        provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
                      ];
                    }),
                }),
              adapterInstanceIds: [museInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(commands.length > 0 ? [task] : [])
                        : {
                            ...childProjection,
                            thread: {
                              ...childProjection.thread,
                              providerInstanceId: museInstanceId,
                              modelSelection: { instanceId: museInstanceId, model },
                            },
                          },
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("re-probes a signed-out provider before reporting it unable to run a child task", () =>
    Effect.gen(function* () {
      const piInstanceId = ProviderInstanceId.make("pi");
      const pi = providerSnapshot({
        instanceId: piInstanceId,
        driver: ProviderDriverKind.make("pi"),
        model: "pi-model",
      });
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      let providers: ReadonlyArray<ServerProvider> = [
        codex,
        { ...pi, status: "warning", auth: { status: "unauthenticated" } },
      ];
      const refreshedInstances: Array<ProviderInstanceId> = [];
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        const entry = capabilities.providers.find(
          (provider) => provider.providerInstanceId === piInstanceId,
        );
        assert.equal(entry?.canRunChildTask, true);
        assert.deepEqual(refreshedInstances, [piInstanceId]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              providerInstances: {
                [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true },
              },
            },
            wrapProviderRegistry: (real) =>
              ProviderRegistry.ProviderRegistry.of({
                ...real,
                getProviders: Effect.sync(() => providers),
                refreshInstance: (instanceId) =>
                  Effect.sync(() => {
                    refreshedInstances.push(instanceId);
                    providers = [codex, pi];
                    return providers;
                  }),
              }),
            adapterInstanceIds: [codexInstanceId, piInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("delegates to a folder-scoped model and returns usage before any work starts", () =>
    Effect.gen(function* () {
      const opencodeInstanceId = ProviderInstanceId.make("opencode");
      const workspaceRoot = "/work/uni";
      const model = "uni/medium-local";
      const machineModels = [
        { slug: "opencode/big-pickle", name: "Big Pickle", isCustom: false, capabilities: null },
      ];
      const opencode: ServerProvider = {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: machineModels,
        workspaceSnapshots: [
          {
            cwd: workspaceRoot,
            checkedAt: "2026-09-13T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: [
              ...machineModels,
              { slug: model, name: "Medium Local", isCustom: false, capabilities: null },
            ],
          },
        ],
      };
      const commands: Array<unknown> = [];
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: opencodeInstanceId,
        model,
        status: "running",
        result: null,
      });
      const layerService = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : makeThreadProjection(childThreadId, {
                      thread: { modelSelection: { instanceId: opencodeInstanceId, model } },
                    }),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
        wrapProviderRegistry: (real) =>
          ProviderRegistry.ProviderRegistry.of({
            ...real,
            getProviders: Effect.succeed([opencode]),
            refreshInstance: () => Effect.succeed([opencode]),
            refreshWorkspaceSnapshot: () => Effect.succeed([opencode]),
          }),
        adapterInstanceIds: [opencodeInstanceId],
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope, { search: "local" });
        assert.deepEqual(
          capabilities.providers
            .find((provider) => provider.providerInstanceId === opencodeInstanceId)
            ?.models.map((listed) => listed.id),
          [model],
        );
        const result = yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: { providerInstanceId: opencodeInstanceId, model },
          mode: "async",
          clientRequestId: "folder-scoped-model",
        });
        assert.equal(result.model, model);
        assert.deepEqual(result.usage, {
          status: "unavailable",
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          costUsd: null,
          costSource: "unpriced",
          models: [],
          turns: 0,
        });
        assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
          instanceId: opencodeInstanceId,
          model,
        });
      }).pipe(Effect.provide(layerService));
    }),
  );

  const notARepository = (cwd: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.resolveCommit",
      command: "git rev-parse --verify HEAD^{commit}",
      cwd,
      detail: "fatal: not a git repository (or any of the parent directories): .git",
    });

  it.effect.each([
    { name: "a resolved HEAD", lookupFails: false },
    { name: "a non-Git folder", lookupFails: true },
  ])("creates chats and shared delegated tasks with $name", ({ lookupFails }) =>
    Effect.gen(function* () {
      const workspaceRoot = yield* checkpointWorkspace("mcp-start-commit-project");
      const worktreePath = yield* checkpointWorkspace("mcp-start-commit-worktree");
      const worktreeHead = "b".repeat(40);
      const rootHead = "c".repeat(40);
      const parentStartCommit = "a".repeat(40);
      const expectedCommit = lookupFails ? undefined : worktreeHead;
      const model = "gpt-5.4";
      const driver = ProviderDriverKind.make("codex");
      const target = { providerInstanceId: codexInstanceId, model };
      const providers = [providerSnapshot({ instanceId: codexInstanceId, driver, model })];
      const lookups: Array<string> = [];

      yield* Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* projects.create({
          commandId: CommandId.make("starting-commit:project"),
          projectId,
          title: "Project",
          workspaceRoot,
        });
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("starting-commit:parent"),
          threadId: parentThreadId,
          projectId,
          title: "Parent",
          modelSelection: { instanceId: codexInstanceId, model },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "parent-branch",
          worktreePath,
          startCommit: parentStartCommit,
          initialMessage: {
            messageId: MessageId.make("starting-commit:message"),
            text: "Check the workspace.",
            attachments: [],
          },
          createdBy: "user",
          creationSource: "web",
        });

        const created = yield* service.createThreads(scope, {
          threads: [{ title: "Another chat", target }],
          clientRequestId: "create-starting-commit",
        });
        const delegated = yield* service.delegateTask(scope, {
          task: "Review the workspace.",
          target,
          isolation: "shared",
          mode: "async",
          clientRequestId: "delegate-starting-commit",
        });
        const createdId = created.threads[0]?.threadId;
        const delegatedId = delegated.childThreadId;
        assert(createdId !== undefined && delegatedId !== null);
        for (const id of [createdId, delegatedId]) {
          const { thread } = yield* threads.getThreadProjection(id);
          assert.strictEqual(thread.worktreePath, worktreePath);
          assert.strictEqual(thread.startCommit, expectedCommit);
          assert.strictEqual(Object.hasOwn(thread, "startCommit"), !lookupFails);
        }
        assert.deepStrictEqual(lookups, [worktreePath, worktreePath]);

        const server = yield* McpServer.McpServer;
        const clientInfo = { name: "test", version: "1" };
        const read = yield* server
          .callTool({
            name: "t3_thread_read",
            arguments: { threadId: createdId, include: ["thread"] },
          })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, {
              clientId: 1,
              clientCapabilities: {},
              clientInfo,
              protocolVersion: "2025-06-18",
              initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
              getClient: Effect.die("unused"),
            }),
          );
        assert.isFalse(read.isError ?? false, JSON.stringify(read.content));
        const page = yield* decodeThreadReadView(read.structuredContent);
        assert.strictEqual(page.thread.startCommit, expectedCommit);
        assert.strictEqual(Object.hasOwn(page.thread, "startCommit"), !lookupFails);
      }).pipe(
        Effect.provide(
          McpHttpServer.layerOrchestratorToolkit.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(ProviderRegistryMock.layer(providers)),
            Layer.provideMerge(
              layerIsolatedMcpEnvironment({
                name: "mcp-starting-commit",
                adapters: [makeStubAdapter(codexInstanceId, driver)],
                providers,
                resolveCommit: ({ cwd, revision }) => {
                  assert.strictEqual(revision, "HEAD");
                  lookups.push(cwd);
                  return lookupFails
                    ? Effect.fail(notARepository(cwd))
                    : Effect.succeed({ commitSha: cwd === worktreePath ? worktreeHead : rootHead });
                },
              }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("returns a blocked child as waiting from delegate_task and task_status", () =>
    Effect.gen(function* () {
      const task = makeSubagent({ id: taskId, threadId: parentThreadId, childThreadId });
      const run = makeRun({
        id: RunId.make("run:waiting-delegate"),
        threadId: childThreadId,
        delegatedTaskId: taskId,
        status: "queued",
        accountWait: {
          reason: "backgroundWork",
          accountKey: null,
          until: null,
          canSpendKept: false,
        },
      });
      let created = false;
      const layer = layerOrchestratorMcp({
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapterInstanceIds: [codexInstanceId],
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "Project",
                workspaceRoot: "/work/project",
              } as never),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? parentProjection(created ? [task] : [])
                  : { ...childProjection, runs: [run] },
              ),
            delegatedWaitState: (_, { subagents }) =>
              Effect.succeed({ limitedRunIds: new Set(), subagents }),
            dispatch: () =>
              Effect.sync(() => {
                created = true;
                return {
                  sequence: 1,
                  storedEvents: [
                    { event: { type: "subagent.updated", payload: task } },
                    { event: { type: "run.created", threadId: childThreadId, payload: run } },
                  ],
                } as never;
              }),
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const launched = yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: { model: "gpt-5.4" },
          mode: "async",
        });
        const status = yield* service.taskStatus(scope, taskId);
        for (const result of [launched, status]) {
          assert.equal(result.workState, "waiting_to_start");
          assert.include(result.next ?? "", "background work");
          assert.include(result.next ?? "", "Check task_status");
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("gives a worktree child in a project whose folder holds several repositories", () =>
    Effect.gen(function* () {
      // A plain project folder: Git finds no repository at its root, only in a/ and b/.
      const workspaceRoot = "/work/several-repos";
      const commands: Array<unknown> = [];
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      });
      const layerService = layerOrchestratorMcp({
        wrapThreadLaunch: (real) =>
          ThreadLaunchService.ThreadLaunchService.of({
            ...real,
            isNonGitProject: () => Effect.succeed(true),
            childWorktreeRepositories: () => Effect.undefined,
          }),
        wrapGit: (real) =>
          GitVcsDriver.GitVcsDriver.of({
            ...real,
            resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? (() => {
                      const parent = parentProjection(commands.length > 0 ? [task] : []);
                      return {
                        ...parent,
                        thread: { ...parent.thread, worktreePath: null },
                      } as OrchestrationV2ThreadProjection;
                    })()
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
        providers: [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ],
        adapterInstanceIds: [codexInstanceId],
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome({ id: projectId, title: "parent", workspaceRoot } as never),
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service
          .delegateTask(scope, {
            task: "Add a line to a/README.md.",
            target: { model: "gpt-5.4" },
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-several-repos",
          })
          .pipe(Effect.result);
        assert.isTrue(
          Result.isSuccess(result),
          `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
        );
        assert.equal(
          (commands[0] as { workspaceStrategy?: { type: string } }).workspaceStrategy?.type,
          "worktree",
        );
      }).pipe(Effect.provide(layerService));
    }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
        });
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service
            .delegateTask(scope, {
              task: "Add a line to a/README.md.",
              target: { model: "gpt-5.4" },
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-several-repos-parent-branch",
            })
            .pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
          );
          assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
            baseRef: "feature/parent",
            repositories: [{ path: `${workspaceRoot}/a` }],
          });
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? (() => {
                            const parent = parentProjection(commands.length > 0 ? [task] : []);
                            return {
                              ...parent,
                              thread: {
                                ...parent.thread,
                                worktreePath: "/work/task-folders/parent/several-repos",
                                branch: "feature/parent",
                              },
                            };
                          })()
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
              wrapProjects: (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () =>
                    Effect.succeedSome(
                      makeProject({ id: projectId, title: "parent", workspaceRoot }),
                    ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(true),
                  childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
                }),
              wrapGit: (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
                }),
            }),
          ),
        );
      }),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.effect(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "main"],
            ["checkout", "-b", "release"],
            ["commit", "--allow-empty", "-m", "release"],
          ]) {
            yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
          }
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              task: "Change a and b together.",
              target: { model: "gpt-5.4" },
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-parent-branch",
            });
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
              .workspaceStrategy;
            assert.include(
              JSON.stringify(workspaceStrategy),
              "release",
              "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "release" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    childWorktreeRepositories: () => Effect.undefined,
                  }),
              }),
            ),
          );
        }),
      ),
  );

  // Past TASK_FOLDER_DEFAULT_REPOSITORIES_MAX the launch's default selection takes none,
  // and delegate_task cannot name repositories, so a Git-root project must pass them itself.
  it.effect(
    "a worktree child of a Git-root project with more than 8 nested repositories gets them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-nested-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "root"],
          ]) {
            yield* git.execute({ operation: "delegate-nested-test", cwd: workspaceRoot, args });
          }
          const nested = Array.from({ length: 9 }, (_, index) => ({
            path: `${workspaceRoot}/nested${index + 1}`,
          }));
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = yield* service
              .delegateTask(scope, {
                task: "List your folder.",
                target: { model: "gpt-5.4" },
                isolation: "worktree",
                mode: "async",
                clientRequestId: "worktree-git-root-many-nested",
              })
              .pipe(Effect.result);
            // Refusing with a reason is also acceptable; launching silently without them is not.
            if (Result.isFailure(result)) return;
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: object })
              .workspaceStrategy;
            assert.deepInclude(
              workspaceStrategy,
              { repositories: nested, discoveredOptional: true },
              `the child launched without the project's nested repositories: ${JSON.stringify(workspaceStrategy)}`,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "main" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    // What the project's task-folder plan offers for its 9 tracked repositories.
                    childWorktreeRepositories: () => Effect.succeed(nested),
                  }),
              }),
            ),
          );
        }),
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: altInstanceId,
        childThreadId,
        prompt: "Summarize the diff.",
        model: "gpt-5.4",
        status: "running",
      });
      let delegated = false;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex"), model: "gpt-5.4" },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: altInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId, altInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection(delegated ? [task] : [])
                      : childProjection,
                  ),
                isProviderInstanceEnabledForProject: ({ instanceId }) =>
                  Effect.succeed(instanceId !== codexInstanceId),
                assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
                  instanceId === codexInstanceId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      )
                    : Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        delegated = true;
                      }),
                    ),
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const childRun = makeRun({
          id: childRunId,
          threadId: childThreadId,
          workspacePreparation: { type: "root" },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex"), model: "gpt-5.4" },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId ? parentProjection([]) : childProjection,
                    ),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    command.type === "delegated_task.wake-policy"
                      ? Ref.update(wakePolicies, (policies) => [
                          ...policies,
                          command.completionWake,
                        ]).pipe(Effect.as({ sequence: 3, storedEvents: [] }))
                      : Deferred.succeed(runCommitted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishDispatch)),
                          Effect.as({
                            sequence: 2,
                            storedEvents: [
                              subagentUpdatedEvent(1, task),
                              runCreatedEvent(2, childRun),
                            ],
                          }),
                        ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  prepareRun: (input) =>
                    input.runId === childRunId
                      ? Deferred.succeed(prepared, undefined)
                      : Effect.void,
                }),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const slot = { current: unavailable };
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
          providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
        ];
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-create-retry",
          runtimePolicyOverride: { cwd },
          adapters: [codexInstanceId, altInstanceId].map((instanceId) =>
            makeStubAdapter(instanceId, driver),
          ),
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          },
          providers,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);
          assert.deepEqual(
            yield* service.createThreads(scope, { ...request, threads: [{}] }),
            first,
          );
          // Only the accepted entry of a grown batch is a retry.
          const grown = yield* service
            .createThreads(scope, { ...request, threads: [{}, {}] })
            .pipe(Effect.flip);
          assert.equal(grown.code, "invalid_request");
          assert.include(grown.message, "pass threads[1].target.model, for example");

          const savedSelection = {
            ...selection,
            options: [{ id: "_t3/session-mode", value: "ask" }],
          };
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("configure-empty-child"),
            threadId: child.threadId,
            modelSelection: savedSelection,
          });

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          slot.current = {
            ...unavailable,
            mayStart: Effect.succeed({
              allowed: false,
              reason: "This coordinator is switched off.",
            }),
          };
          const blocked = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "blocked" })
            .pipe(Effect.flip);
          assert.equal(blocked.message, "This coordinator is switched off.");
          assert.deepEqual(yield* service.createThreads(scope, request), first);
          const blockedRetry = yield* service.createThreads(scope, withPrompt).pipe(Effect.flip);
          assert.equal(blockedRetry.message, "This coordinator is switched off.");
          slot.current = unavailable;
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, savedSelection);
          assert.deepEqual(before.thread.launchedFrom, { threadId: scope.thread!.threadId });
          assert.equal(before.messages.length, 1);
          const emptyRequest = { ...request, clientRequestId: "empty" };
          const empty = yield* service.createThreads(scope, emptyRequest);
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          if (parentEnabled) {
            const emojiAtLimit = yield* service.createThreads(scope, {
              threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
              clientRequestId: "emoji-title",
            });
            const titled = yield* orchestrator.getThreadProjection(
              emojiAtLimit.threads[0]!.threadId,
            );
            assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
            // One commit holds a prompted thread and its run, so no client sees it idle between.
            const promptedCommits = yield* orchestrator
              .streamStoredEventsFrom({ threadId: titled.thread.id })
              .pipe(
                Stream.filter(
                  ({ event }) => event.type === "thread.created" || event.type === "run.created",
                ),
                Stream.take(2),
                Stream.runCollect,
              );
            assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

            const multilinePrompt = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  prompt: "Review the auth flow\n\nPay special attention to token renewal.",
                },
              ],
              clientRequestId: "first-line-title-prompt",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilinePrompt.threads[0]!.threadId)).thread
                .title,
              "Review the auth flow",
            );
            const multilineTitle = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  title: "Auth review\nIgnore this",
                  prompt: "Review the auth flow",
                },
              ],
              clientRequestId: "first-line-title-explicit",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilineTitle.threads[0]!.threadId)).thread
                .title,
              "Auth review",
            );
          }

          const selectedIndex = parentEnabled ? 0 : 1;
          const original = providers[selectedIndex]!;
          const unprompted = { ...request, clientRequestId: "unprompted" };
          const idle = yield* service.createThreads(scope, unprompted);
          providers[selectedIndex] = providerSnapshot({
            instanceId: selection.instanceId,
            driver,
            model: "gpt-5.6",
          });
          assert.deepEqual(yield* service.createThreads(scope, emptyRequest), empty);
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          for (const clientRequestId of ["fresh", "empty"]) {
            const error = yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId })
              .pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
          }
          // A retry that names no model keeps the accepted one, though the catalog dropped it.
          const prompted = yield* service.createThreads(scope, {
            ...unprompted,
            threads: [{ prompt: "Go" }],
          });
          assert.equal(prompted.threads[0]?.threadId, idle.threads[0]?.threadId);
          assert.isNotNull(prompted.threads[0]!.runId);
          assert.equal(prompted.threads[0]?.model, model);
          providers[selectedIndex] = original;

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, savedSelection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(
          Effect.provide(layerTest),
          Effect.provideService(CoordinatorThread, { read: Effect.succeed(parentThreadId) }),
          Effect.provideService(SwitchSlot, slot),
        );
      }),
  );

  it.effect("replays an accepted delegation after its model leaves the catalog", () => {
    const driver = ProviderDriverKind.make("codex");
    const snapshot = (model: string) =>
      providerSnapshot({ instanceId: codexInstanceId, driver, model });
    const providers = [snapshot("gpt-5.5")];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:create"),
        threadId: parentThreadId,
        projectId,
        title: "MCP parent",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:start"),
        threadId: parentThreadId,
        messageId: MessageId.make("parent:message"),
        text: "Delegate a task.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const request = {
        task: "Summarize the diff.",
        target: { providerInstanceId: codexInstanceId, model: "gpt-5.5" },
        mode: "async" as const,
        clientRequestId: "delegate-retry",
      };
      const first = yield* service.delegateTask(scope, request);
      providers[0] = snapshot("gpt-5.6");

      const retried = yield* service.delegateTask(scope, request);
      assert.equal(retried.taskId, first.taskId);
      assert.equal(retried.childThreadId, first.childThreadId);
      const fresh = yield* service
        .delegateTask(scope, { ...request, clientRequestId: "delegate-fresh" })
        .pipe(Effect.flip);
      assert.equal(fresh.code, "model_unavailable");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents.length, 1);
    }).pipe(
      Effect.provide(
        layerIsolatedMcpEnvironment({
          name: "mcp-delegate-retry",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers,
        }),
      ),
    );
  });

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const options = [{ id: "reasoningEffort", value: "medium" }];
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-wait-cancelled",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
          wrapThreads: (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
          // Records the task as the real delegation does once the linked environment launched it.
          wrapRemoteDelegation: (real, orchestrator) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4", options },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
              target: {
                model: "gpt-5.4",
                ...(placement === "remote" ? { environmentId: remoteChild.environmentId } : {}),
              },
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.title, "Review change");
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          // Local and linked tasks both report the options they were launched with.
          assert.deepEqual((yield* service.taskStatus(scope, task!.id)).options, options);
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          driver,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          let delegated = false;

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const model =
              testCase.selectedInstanceId === codexAltInstanceId ? "codex-alt-model" : "gpt-5.4";
            const target =
              testCase.name === "inherited-unavailable"
                ? ({ model } as const)
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                      model,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver, model } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver,
                    model: "gpt-5.4",
                    enabled: testCase.inheritedEnabled,
                  }),
                  providerSnapshot({
                    instanceId: codexAltInstanceId,
                    driver: testCase.candidateDriver,
                    model: "codex-alt-model",
                    enabled: testCase.peerEnabled,
                  }),
                ],
                adapterInstanceIds:
                  testCase.name === "explicit-disabled-without-adapter"
                    ? [codexAltInstanceId]
                    : [codexInstanceId, codexAltInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(delegated ? [task] : [], parentModelSelection)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            delegated = true;
                          }),
                        ),
                        Effect.as({
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        }),
                      ),
                  }),
              }),
            ),
          );
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted?: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      layerOrchestratorMcp({
        wrapGit: (real) =>
          GitVcsDriver.GitVcsDriver.of({
            ...real,
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(threadId === boundThreadId ? boundThread : null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeedSome(
                makeProject({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () =>
              created === undefined
                ? Effect.succeed({ tasks })
                : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
            upsert: (input) =>
              (upserted === undefined
                ? Effect.void
                : Ref.update(upserted, (count) => count + 1)
              ).pipe(
                Effect.andThen(
                  created === undefined || input.commandId === undefined
                    ? Effect.void
                    : Ref.set(created, [
                        {
                          ...saved,
                          id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                        },
                      ]),
                ),
                Effect.as({ task: saved }),
              ),
          }),
      });

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists tasks without their prompts unless one task is named", () =>
      Effect.gen(function* () {
        const named = task({});
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([named], null)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.scheduledTaskId, summary.prompt]),
          [[named.id, undefined]],
        );
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          scheduledTaskId: named.id,
        });
        assert.equal(one.tasks[0]?.prompt, named.prompt);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, undefined, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          // Creating with a check is refused below full access, and nothing is saved.
          const checked = yield* mcp
            .scheduleTask(supervisedClient, {
              projectId,
              prompt: "Check the build",
              schedule: { type: "webhook" },
              checkScript: "exit 1",
            })
            .pipe(Effect.flip);
          assert.include(checked.message, "only a full-access chat");
          assert.equal(yield* Ref.get(upserted), 0);
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
        readonly hiddenModels?: ReadonlyArray<string>;
        readonly providers?: McpServiceOverrides["providers"];
      } = { project: existing.modelSelection },
    ) =>
      layerOrchestratorMcp({
        settings:
          defaults.environment === undefined
            ? {}
            : {
                defaultModelSelection: defaults.environment,
                providerModelPreferences: {
                  [defaults.environment.instanceId]: {
                    hiddenModels: defaults.hiddenModels ?? [],
                    modelOrder: [],
                  },
                },
              },
        ...(defaults.providers === undefined ? {} : { providers: defaults.providers }),
        wrapGit: (real) => GitVcsDriver.GitVcsDriver.of({ ...real, ...git }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: () => Effect.succeed(null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome(
                makeProject({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () => Effect.succeed({ tasks: [existing] }),
            upsert: (input) =>
              Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                Effect.andThen(
                  inputs === undefined ? Effect.void : Ref.update(inputs, (all) => [...all, input]),
                ),
                Effect.as({ task: existing }),
              ),
          }),
      });
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("titles a task from its prompt's first non-blank line", () =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "  \n  Check the build every morning\nThen report",
          schedule,
        });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.title),
          ["Check the build every morning"],
        );
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "config-fast",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              {
                project: null,
                environment: environmentDefault,
                providers: [
                  {
                    instanceId: environmentDefault.instanceId,
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-01-01T00:00:00Z",
                    models: [
                      {
                        slug: environmentDefault.model,
                        name: environmentDefault.model,
                        isCustom: false,
                        capabilities: {
                          optionDescriptors: [
                            {
                              id: "serviceTier",
                              label: "Service Tier",
                              type: "select",
                              options: [
                                { id: "default", label: "Standard" },
                                { id: "priority", label: "Fast", isDefault: true },
                              ],
                              currentValue: "priority",
                            },
                          ],
                        },
                      },
                    ],
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ),
          ),
        );
        const linked = { ...client, client: { ...client.client!, linked: true } };
        for (const caller of [client, linked]) {
          yield* mcp.scheduleTask(caller, { projectId, prompt: "Check the build", schedule });
        }
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [
            // An outside app acts for the user, so the Fast tier in their Codex config applies.
            environmentDefault,
            { ...environmentDefault, options: [{ id: "serviceTier", value: "default" }] },
          ],
        );
      }),
    );

    it.effect("passes over a hidden environment default", () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              {
                project: null,
                environment: { instanceId, model: "claude-opus" },
                hiddenModels: ["claude-opus"],
                providers: [
                  {
                    instanceId,
                    driver: ProviderDriverKind.make("claudeAgent"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-01-01T00:00:00Z",
                    models: ["claude-opus", "claude-sonnet"].map((slug) => ({
                      slug,
                      name: slug,
                      isCustom: false,
                      capabilities: null,
                    })),
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [{ instanceId, model: "claude-sonnet" }],
        );
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { model: inherited.model, options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { model: inherited.model, options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { model: inherited.model, options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: {
              providerInstanceId: peerId,
              model: inherited.model,
              options: { reasoningEffort: "max" },
            },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "a retry that named no model keeps the caller's",
            retry: true,
            target: {},
            expected: inherited,
          },
          {
            name: "a retry resolves the default from the provider's own order, not the user's star",
            retry: true,
            settings: { favorites: [{ provider: peerId, model: "peer-third" }] },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry is not refused for options its model no longer accepts",
            retry: true,
            target: { model: "ultracode-model", options: { effort: "low" } },
            expected: { instanceId: codexInstanceId, model: "ultracode-model" },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "change provider to the user's default model takes that default's options",
            settings: {
              defaultModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "change provider to the user's fallback model takes its options, not an agent mode",
            settings: {
              fallbackModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [
                  { id: "thought_level", value: "high" },
                  { id: "agent_mode", value: "yolo" },
                ],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "a configured Fast tier nobody chose for the task becomes Standard",
            target: { model: "config-fast" },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "an explicit Fast tier stays",
            target: { model: "config-fast", options: { serviceTier: "priority" } },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a Fast tier saved with the user's default model stays",
            settings: {
              defaultModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "priority" }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "Fast saved with the older toggle stays",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "fastMode", value: true }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a tier saved as `fast` is advertised by its listed id, which a task can pass back",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "fast" }],
              },
            },
            target: { model: "config-fast" },
            passAdvertisedTier: true,
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "clearing options does not fall back to a configured Fast tier",
            parent: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
            target: { model: "config-fast", options: {} },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "a parent on the configured Fast tier passes it on",
            parent: { instanceId: codexInstanceId, model: "config-fast" },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: { instanceId: codexInstanceId, model: "config-fast" },
          },
          {
            name: "a configured Flex tier still applies",
            target: { model: "config-flex" },
            expected: { instanceId: codexInstanceId, model: "config-flex" },
          },
        ] as const;
        const providers: ReadonlyArray<ServerProvider> = [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver,
              model: inherited.model,
            }),
            models: [
              ...[inherited.model, "other-model"].map((model) => ({
                slug: model,
                name: model,
                isCustom: false,
                capabilities: null,
                ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
              })),
              ...[
                { slug: "config-fast", tier: "priority" },
                { slug: "config-flex", tier: "flex" },
              ].map(({ slug, tier }) => ({
                slug,
                name: slug,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "serviceTier",
                      label: "Service Tier",
                      type: "select" as const,
                      options: [
                        { id: "default", label: "Standard" },
                        { id: tier, label: tier, isDefault: true },
                      ],
                      currentValue: tier,
                    },
                  ],
                },
              })),
              {
                slug: "ultracode-model",
                name: "ultracode-model",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                    { id: "ultracode", label: "Ultracode", type: "boolean" },
                  ],
                },
              },
            ],
          },
          {
            ...providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
            models: [inherited.model, "peer-second", "peer-third"].map((model) => ({
              slug: model,
              name: model,
              isCustom: false,
              capabilities: null,
              ...(model === "peer-second" ? { aliases: ["peer-second-previous"] } : {}),
            })),
          },
          {
            ...providerSnapshot({
              instanceId: antigravityId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      role: "reasoning",
                      label: "Thinking",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                    {
                      id: "agent_mode",
                      role: "mode",
                      label: "Mode",
                      type: "select",
                      options: [{ id: "yolo", label: "YOLO" }],
                    },
                  ],
                },
              },
            ],
          },
        ];
        for (const testCase of cases) {
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const parent: ModelSelection = "parent" in testCase ? testCase.parent : inherited;
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, parent.options ?? []);
            const advertised = capabilities.providers[0]?.models.find(
              ({ id }) => id === "config-fast",
            )?.options;
            assert.deepEqual(
              advertised,
              [
                {
                  id: "serviceTier",
                  values: ["default", "priority"],
                  default: "advertisedTier" in testCase ? testCase.advertisedTier : "default",
                },
              ],
              testCase.name,
            );
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({
                ...testCase.target,
                ...("passAdvertisedTier" in testCase
                  ? { options: { serviceTier: advertised?.[0]?.default } }
                  : {}),
              }),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                settings: "settings" in testCase ? testCase.settings : {},
                providers,
                adapterInstanceIds: [codexInstanceId, peerId, antigravityId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed("retry" in testCase),
                    assertProviderInstanceEnabled: () => Effect.void,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(commands.length > 0 ? [task] : [], parent)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }
      }),
  );

  it.effect("refuses a delegate or a batch that names no model, before any command", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const peerId = ProviderInstanceId.make("codex-peer");
      const commands: Array<OrchestrationV2ServerCommand> = [];
      const named = { target: { model: "gpt-5.4" }, prompt: "Review the change." };
      const refusal = (fields: string) => ({
        code: "invalid_request",
        message: `Nothing was started: pass ${fields}, for example "gpt-5.4", the model this thread runs. orchestrator_capabilities lists others.`,
      });
      const refused = <A>(call: Effect.Effect<A, OrchestratorMcpFailure>) =>
        call.pipe(
          Effect.flip,
          Effect.map(({ code, message }) => ({ code, message })),
        );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const target of [
          undefined,
          {},
          { options: [{ id: "reasoningEffort", value: "high" }] },
          { providerInstanceId: codexInstanceId },
          { providerInstanceId: peerId },
          { driverKind: driver },
        ]) {
          assert.deepEqual(
            yield* refused(service.delegateTask(scope, { task: "Review the change.", target })),
            refusal("target.model"),
            JSON.stringify(target),
          );
        }
        for (const [threads, fields] of [
          [[named, { prompt: "Check the build." }], "threads[1].target.model"],
          [[named, { title: "Draft" }], "threads[1].target.model"],
          [
            [{ target: { providerInstanceId: peerId } }, named, {}],
            "threads[0].target.model, threads[2].target.model",
          ],
        ] as const) {
          assert.deepEqual(
            yield* refused(service.createThreads(scope, { threads })),
            refusal(fields),
          );
        }
        assert.deepEqual(commands, []);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: { favorites: [{ provider: peerId, model: "peer-model" }] },
            providers: [
              providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
              providerSnapshot({ instanceId: peerId, driver, model: "peer-model" }),
            ],
            adapterInstanceIds: [codexInstanceId, peerId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                getThreadRecords: () => Effect.succeed(parentProjection([])),
                dispatch: (command) =>
                  Effect.sync(() => {
                    commands.push(command);
                    return emptyDispatchResult;
                  }),
              }),
          }),
        ),
      );
    }),
  );

  describe("delegate profiles", () => {
    const codex = ProviderDriverKind.make("codex");
    const claude = ProviderDriverKind.make("claudeAgent");
    const reviewId = ProviderInstanceId.make("claude-review");
    const spareId = ProviderInstanceId.make("claude-spare");
    const reviewer = {
      name: "reviewer",
      roles: ["review", "design"],
      model: "opus",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    } as const;
    const reviewerSelection = {
      instanceId: reviewId,
      model: "opus",
      options: reviewer.options,
    };
    const configured = {
      providerInstances: {
        [codexInstanceId]: { driver: codex, enabled: true },
        [reviewId]: { driver: claude, enabled: true, delegateProfile: reviewer },
        [spareId]: {
          driver: claude,
          enabled: true,
          delegateProfile: { name: "tester", roles: ["test"], model: "sonnet" },
        },
      },
    } as const satisfies TestServerSettingsInput;
    const withSpare = (spare: { enabled: boolean; name: string; roles: ReadonlyArray<"review"> }) =>
      ({
        providerInstances: {
          ...configured.providerInstances,
          [spareId]: {
            driver: claude,
            enabled: spare.enabled,
            delegateProfile: { name: spare.name, roles: spare.roles, model: "sonnet" },
          },
        },
      }) satisfies TestServerSettingsInput;
    const claudeSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
      ...providerSnapshot({ instanceId, driver: claude }),
      models: ["opus", "sonnet"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
    });
    const codexSnapshot: ServerProvider = {
      ...providerSnapshot({ instanceId: codexInstanceId, driver: codex }),
      models: ["gpt-5.4", "gpt-5.5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
    };
    const run = <A>(
      use: (
        service: OrchestratorMcpService.OrchestratorMcpService["Service"],
      ) => Effect.Effect<A, OrchestratorMcpFailure>,
      options: {
        readonly settings?: TestServerSettingsInput;
        readonly providers?: ReadonlyArray<ServerProvider>;
      } = {},
    ) =>
      Effect.gen(function* () {
        const providers = options.providers ?? [
          codexSnapshot,
          claudeSnapshot(reviewId),
          claudeSnapshot(spareId),
        ];
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshed: Array<ProviderInstanceId> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          status: "running",
        });
        const outcome = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap(use),
          Effect.result,
          Effect.provide(
            layerOrchestratorMcp({
              settings: options.settings ?? configured,
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  getProviders: Effect.succeed(providers),
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshed.push(instanceId);
                      return providers;
                    }),
                }),
              adapterInstanceIds: [codexInstanceId, reviewId, spareId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(commands.length > 0 ? [task] : [])
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return { sequence: 1, storedEvents: [subagentUpdatedEvent(1, task)] };
                    }),
                }),
            }),
          ),
        );
        return { outcome, commands, refreshed };
      });

    it.effect.each([
      {
        name: "lists each configured profile and whether the project may use it",
        settings: {
          ...configured,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [spareId]: { enabled: false } } },
          },
        },
        caller: scope,
        expected: [
          {
            name: "reviewer",
            roles: ["review", "design"],
            providerInstanceId: reviewId,
            model: "opus",
            enabledForProject: true,
          },
          {
            name: "tester",
            roles: ["test"],
            providerInstanceId: spareId,
            model: "sonnet",
            enabledForProject: false,
          },
        ],
      },
      { name: "omits profiles when none is configured", settings: {}, caller: scope },
      {
        name: "omits profiles for a caller that is no thread here",
        settings: configured,
        caller: {
          ...scope,
          thread: undefined,
          client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
        },
      },
    ] as const)("$name", ({ settings, caller, ...rest }) =>
      Effect.gen(function* () {
        const { outcome } = yield* run((service) => service.capabilities(caller, {}), {
          settings,
        });
        assert.isTrue(Result.isSuccess(outcome));
        if (Result.isSuccess(outcome)) {
          assert.deepEqual(
            outcome.success.delegateProfiles,
            "expected" in rest ? [...rest.expected] : undefined,
          );
        }
      }),
    );

    it.effect.each([
      {
        name: "a profile name picks its instance, model and options",
        input: { target: { profile: "reviewer" } },
        expected: reviewerSelection,
      },
      {
        name: "a role alone picks the profile that lists it",
        input: { role: "design" },
        expected: reviewerSelection,
      },
      {
        name: "a named profile wins over the role's",
        input: { role: "review", target: { profile: "tester" } },
        expected: { instanceId: spareId, model: "sonnet" },
      },
      {
        name: "a named instance without a model uses its own profile, whatever the role",
        input: { role: "test", target: { providerInstanceId: reviewId } },
        expected: reviewerSelection,
      },
      {
        name: "a named instance and model win over the role's profile",
        input: {
          role: "review",
          target: { providerInstanceId: codexInstanceId, model: "gpt-5.5" },
        },
        expected: { instanceId: codexInstanceId, model: "gpt-5.5" },
      },
      {
        name: "a named instance and model win over a named profile",
        input: {
          target: { providerInstanceId: codexInstanceId, model: "gpt-5.5", profile: "reviewer" },
        },
        expected: { instanceId: codexInstanceId, model: "gpt-5.5" },
      },
      {
        name: "the profile's own instance and model, both named, are used without its options",
        input: { target: { providerInstanceId: reviewId, model: "opus", profile: "reviewer" } },
        expected: { instanceId: reviewId, model: "opus" },
      },
      {
        name: "a named driver and model win over the role's profile",
        input: { role: "review", target: { driverKind: codex, model: "gpt-5.5" } },
        expected: { instanceId: codexInstanceId, model: "gpt-5.5" },
      },
      {
        name: "a model alone keeps the caller's instance, whatever the role",
        input: { role: "review", target: { model: "gpt-5.5" } },
        expected: { instanceId: codexInstanceId, model: "gpt-5.5" },
      },
      {
        name: "a model beside a profile replaces its model and drops its options",
        input: { target: { profile: "reviewer", model: "sonnet" } },
        expected: { instanceId: reviewId, model: "sonnet" },
      },
      {
        name: "given options override the profile's one by one",
        input: { role: "review", target: { options: [{ id: "effort", value: "low" }] } },
        expected: {
          instanceId: reviewId,
          model: "opus",
          options: [
            { id: "fastMode", value: true },
            { id: "effort", value: "low" },
          ],
        },
      },
      {
        name: "empty options clear the profile's",
        input: { target: { profile: "reviewer", options: [] } },
        expected: { instanceId: reviewId, model: "opus", options: [] },
      },
      {
        name: "this server's own environment id still reads its profiles",
        input: { target: { profile: "reviewer", environmentId: scope.environmentId } },
        expected: reviewerSelection,
      },
      {
        name: "a disabled instance does not compete for a name or role",
        settings: withSpare({ enabled: false, name: "reviewer", roles: ["review"] }),
        input: { role: "review" },
        expected: reviewerSelection,
      },
    ] as const)("$name", ({ input, expected, ...options }) =>
      Effect.gen(function* () {
        const { outcome, commands } = yield* run(
          (service) => service.delegateTask(scope, { task: "Check the change.", ...input }),
          options,
        );
        assert.isTrue(Result.isSuccess(outcome), JSON.stringify(outcome));
        assert.deepEqual(
          commands.map((command) =>
            command.type === "delegated_task.request" ? command.modelSelection : command.type,
          ),
          [expected],
        );
      }),
    );

    const noModel = {
      code: "invalid_request",
      message:
        'Nothing was started: pass target.model, for example "gpt-5.4", the model this thread runs. orchestrator_capabilities lists others.',
    };
    it.effect.each([
      { name: "a role no profile serves", input: { role: "research" }, expected: noModel },
      { name: "no role, profile or model", input: {}, expected: noModel },
      {
        name: "an instance without a profile, though the role has one",
        input: { role: "review", target: { providerInstanceId: codexInstanceId } },
        expected: noModel,
      },
      {
        name: "a driver without a model, though the role has a profile",
        input: { role: "review", target: { driverKind: claude } },
        expected: noModel,
      },
      {
        name: "an unknown profile",
        input: { role: "review", target: { profile: "auditor" } },
        expected: {
          code: "invalid_request",
          message:
            'Nothing was started: no delegate profile is named "auditor". Configured profiles: reviewer, tester.',
        },
      },
      {
        name: "an unknown profile beside a named instance and model",
        input: {
          target: { providerInstanceId: codexInstanceId, model: "gpt-5.5", profile: "auditor" },
        },
        expected: {
          code: "invalid_request",
          message:
            'Nothing was started: no delegate profile is named "auditor". Configured profiles: reviewer, tester.',
        },
      },
      {
        name: "a profile when none is configured",
        settings: {},
        input: { target: { profile: "reviewer" } },
        expected: {
          code: "invalid_request",
          message:
            'Nothing was started: no delegate profile is named "reviewer". None is configured.',
        },
      },
      {
        name: "a profile name two enabled instances claim",
        settings: withSpare({ enabled: true, name: "reviewer", roles: [] }),
        input: { target: { profile: "reviewer" } },
        expected: {
          code: "invalid_request",
          message:
            'Nothing was started: more than one enabled provider instance claims delegate profile "reviewer": claude-review, claude-spare. Pass target.providerInstanceId and target.model.',
        },
      },
      {
        name: "a role two enabled instances claim",
        settings: withSpare({ enabled: true, name: "second reviewer", roles: ["review"] }),
        input: { role: "review" },
        expected: {
          code: "invalid_request",
          message:
            'Nothing was started: more than one enabled provider instance claims role "review": claude-review, claude-spare. Pass target.providerInstanceId and target.model.',
        },
      },
      {
        name: "a role whose instance is off for the project",
        settings: {
          ...configured,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [reviewId]: { enabled: false } } },
          },
        },
        input: { role: "review" },
        expected: {
          code: "provider_unavailable",
          message:
            'Nothing was started: no provider instance that claims role "review" is enabled for this project: claude-review (profile "reviewer").',
        },
      },
      {
        name: "a named profile whose instance is off",
        settings: withSpare({ enabled: false, name: "tester", roles: [] }),
        input: { target: { profile: "tester" } },
        expected: {
          code: "provider_unavailable",
          message:
            'Nothing was started: no provider instance that claims delegate profile "tester" is enabled for this project: claude-spare (profile "tester").',
        },
      },
      {
        name: "a role whose instance is signed out, after checking that instance again",
        providers: [
          codexSnapshot,
          { ...claudeSnapshot(reviewId), auth: { status: "unauthenticated" } },
          claudeSnapshot(spareId),
        ],
        input: { role: "review" },
        refreshed: [reviewId],
        expected: {
          code: "provider_unavailable",
          message:
            'Delegate profile "reviewer" cannot be used: Provider claude-review cannot run a child task: Provider is not authenticated.',
        },
      },
      {
        name: "a profile for a linked environment, even with a model",
        input: {
          target: {
            profile: "reviewer",
            model: "opus",
            environmentId: EnvironmentId.make("environment:linked"),
          },
        },
        expected: {
          code: "invalid_request",
          message:
            "Nothing was started: delegate profiles are local to this server, so target.profile cannot be used with target.environmentId. Pass target.model instead; orchestrator_capabilities with this environmentId lists models.",
        },
      },
    ] as const)("refuses $name", ({ input, expected, ...rest }) =>
      Effect.gen(function* () {
        const { outcome, commands, refreshed } = yield* run(
          (service) => service.delegateTask(scope, { task: "Check the change.", ...input }),
          rest,
        );
        assert.isTrue(Result.isFailure(outcome));
        if (Result.isFailure(outcome)) {
          const { code, message } = outcome.failure;
          assert.deepEqual({ code, message }, expected);
        }
        assert.deepEqual(commands, []);
        assert.deepEqual(refreshed, "refreshed" in rest ? [...rest.refreshed] : []);
      }),
    );

    it.effect.each([
      {
        name: "a profile with a model, after the child changed provider",
        slug: "moved-profile",
        input: { target: { profile: "reviewer", model: "sonnet" } },
        change: "move",
      },
      {
        name: "a named profile whose instance was disabled",
        slug: "disabled-profile",
        input: { target: { profile: "reviewer" } },
        change: "disable",
      },
      {
        name: "a role default whose instance was disabled",
        slug: "disabled-role",
        input: { role: "review" },
        change: "disable",
      },
      {
        name: "a named profile whose instance was deleted",
        slug: "deleted-profile",
        input: { target: { profile: "reviewer" } },
        change: "delete",
      },
      {
        name: "a role default whose instance was deleted",
        slug: "deleted-role",
        input: { role: "review" },
        change: "delete",
      },
      {
        name: "a driver alone, after the child moved to another driver",
        slug: "moved-driver",
        input: { target: { driverKind: claude, model: "sonnet" } },
        // A retry may name a driver without a model.
        retry: { target: { driverKind: claude } },
        change: "move",
      },
      {
        name: "a named profile since deleted, whose child thread was deleted too",
        slug: "deleted-child",
        input: { target: { profile: "reviewer" } },
        change: "delete",
        deleteChild: true,
      },
    ] as const)("replays the accepted task for $name", ({ slug, input, change, ...rest }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`mcp-retry-${slug}`);
        const providers: Array<ServerProvider> = [codexSnapshot, claudeSnapshot(reviewId)];
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = { task: "Check the change.", clientRequestId: slug };
          const accepted = yield* service.delegateTask(scope, { ...request, ...input });
          const childThreadId = accepted.childThreadId!;
          if (change === "move") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("child:stop"),
              threadId: childThreadId,
            });
            yield* orchestrator.dispatch({
              type: "provider.switch",
              commandId: CommandId.make("child:switch"),
              threadId: childThreadId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            });
          } else {
            const disabled = change === "disable";
            providers.splice(
              1,
              1,
              ...(disabled ? [{ ...claudeSnapshot(reviewId), enabled: false }] : []),
            );
            yield* settings.updateSettings({
              providerInstances: {
                [codexInstanceId]: { driver: codex, enabled: true },
                ...(disabled
                  ? { [reviewId]: { driver: claude, enabled: false, delegateProfile: reviewer } }
                  : {}),
              },
            });
          }
          if ("deleteChild" in rest) {
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("child:delete"),
              threadId: childThreadId,
            });
            assert.isNull(yield* orchestrator.getThreadShell(childThreadId));
          }
          const retried = yield* service.delegateTask(scope, {
            ...request,
            ...("retry" in rest ? rest.retry : input),
          });
          assert.equal(retried.taskId, accepted.taskId);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            parent.subagents.map(({ id }) => id),
            [accepted.taskId],
          );
        }).pipe(
          Effect.provide(
            layerIsolatedMcpEnvironment({
              name: `mcp-retry-${slug}`,
              runtimePolicyOverride: { cwd },
              adapters: [
                makeStubAdapter(codexInstanceId, codex),
                makeStubAdapter(reviewId, claude),
              ],
              settings: configured,
              providers,
            }),
          ),
        );
      }),
    );

    it.effect("refuses a retry that asks for a broader mode than the parent's", () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-retry-escalation");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            task: "Check the change.",
            target: { model: "gpt-5.4" },
            clientRequestId: "escalation",
          };
          yield* service.delegateTask(scope, request);
          const refused = yield* service
            .delegateTask(scope, { ...request, runtimeMode: "full-access" })
            .pipe(Effect.flip);
          assert.equal(refused.code, "runtime_mode_escalation_denied");
        }).pipe(
          Effect.provide(
            layerIsolatedMcpEnvironment({
              name: "mcp-retry-escalation",
              runtimePolicyOverride: { cwd },
              adapters: [makeStubAdapter(codexInstanceId, codex)],
              providers: [codexSnapshot],
            }),
          ),
        );
      }),
    );

    const withCoordinator = <E>(
      check: (
        service: OrchestratorMcpService.OrchestratorMcpService["Service"],
        orchestrator: Orchestrator.OrchestratorV2["Service"],
      ) => Effect.Effect<void, E>,
      modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
      settings: TestServerSettingsInput = configured,
    ) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-create-by-work");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "Prepare a report",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Start the report work.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          // The caller is a coordinator, so every launch has to say whose chat it is.
          yield* check(
            {
              ...service,
              createThreads: (caller, { threads, ...request }) =>
                service.createThreads(caller, {
                  ...request,
                  threads: threads.map((thread) => ({ forPerson: false, ...thread })),
                }),
            },
            orchestrator,
          );
        }).pipe(
          Effect.provide(
            layerIsolatedMcpEnvironment({
              name: "mcp-create-by-work",
              runtimePolicyOverride: { cwd },
              adapters: [
                makeStubAdapter(codexInstanceId, codex),
                makeStubAdapter(reviewId, claude),
                makeStubAdapter(spareId, claude),
              ],
              settings,
              providers: [
                codexSnapshot,
                {
                  ...claudeSnapshot(reviewId),
                  models: claudeSnapshot(reviewId).models.map((model) => ({
                    ...model,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Effort",
                          type: "select",
                          options: ["high", "xhigh", "max"].map((id) => ({ id, label: id })),
                        },
                        { id: "fastMode", label: "Fast mode", type: "boolean" },
                      ],
                    },
                  })),
                },
                providerSnapshot({ instanceId: spareId, driver: claude, model: "opus" }),
              ],
            }),
          ),
          Effect.provideService(ThreadRoleSlot, {
            current: (thread) =>
              Effect.succeed(thread.id === parentThreadId ? "coordinator" : null),
          }),
        );
      });

    it.effect(
      "create_threads picks Claude models by work and replays the batch without another message",
      () =>
        withCoordinator((service, orchestrator) =>
          Effect.gen(function* () {
            const claudeTarget = { providerInstanceId: reviewId, model: "opus" };
            const refused = yield* service
              .createThreads(scope, { threads: [{ target: claudeTarget, driverBudgetUsd: 5 }] })
              .pipe(Effect.flip);
            assert.equal(refused.code, "invalid_request");
            assert.equal(
              refused.message,
              "Say what this chat does: work is agreed-plan when it only carries out a plan the person agreed, analysis-or-decision when it analyses or decides.",
            );
            const request = {
              clientRequestId: "report-batch",
              threads: [
                {
                  target: claudeTarget,
                  work: "agreed-plan",
                  driverBudgetUsd: 5,
                  prompt: "Apply the approved edits.",
                },
                {
                  target: { ...claudeTarget, model: "sonnet" },
                  work: "analysis-or-decision",
                  driverBudgetUsd: 3,
                  prompt: "Compare the proposed figures.",
                },
                { target: { model: "gpt-5.4" }, driverBudgetUsd: 1, prompt: "Count the pages." },
              ],
            } as const satisfies OrchestratorMcpCreateThreadsInput;
            const created = yield* service.createThreads(scope, request);
            const encoded = yield* encodeCreatedThreads(created);
            assert.deepEqual(
              encoded.threads.map(({ model, modelReason }) => [model, modelReason]),
              [
                ["sonnet", "Used sonnet to carry out an agreed plan."],
                ["opus", "Used opus for analysis or a decision."],
                ["gpt-5.4", undefined],
              ],
            );
            assert.deepEqual(yield* service.createThreads(scope, request), created);
            const replayed = yield* service.createThreads(scope, {
              ...request,
              threads: request.threads.map(({ target, prompt }) => ({ target, prompt })),
            });
            assert.deepEqual(
              replayed.threads.map(({ threadId, runId, model }) => ({ threadId, runId, model })),
              created.threads.map(({ threadId, runId, model }) => ({ threadId, runId, model })),
            );
            const projections = yield* Effect.forEach(created.threads, ({ threadId }) =>
              orchestrator.getThreadProjection(threadId),
            );
            assert.deepEqual(
              projections.map(({ runs }) => runs.length),
              [1, 1, 1],
            );
            assert.deepEqual(
              projections.map(({ messages }) => messages.map(({ text }) => text)),
              [
                [
                  "Apply the approved edits.\n\nThis chat carries out an agreed plan. If something the plan does not settle needs deciding, stop that part and send it back with coordinator_report_status as a question.",
                ],
                ["Compare the proposed figures."],
                ["Count the pages."],
              ],
            );
          }),
        ),
    );

    it.effect("create_threads marks a chat meant for the person", () =>
      withCoordinator((service) =>
        Effect.gen(function* () {
          const marked: Array<ThreadId> = [];
          const created = yield* service
            .createThreads(scope, {
              threads: [{ target: { model: "gpt-5.4" }, forPerson: true, driverBudgetUsd: 5 }],
            })
            .pipe(
              Effect.provideService(CoordinatorService, {
                markPersonChat: (threadId: ThreadId) =>
                  Effect.sync(() => void marked.push(threadId)),
              } as unknown as CoordinatorService["Service"]),
            );
          assert.deepEqual(
            marked,
            created.threads.map(({ threadId }) => threadId),
          );
        }),
      ),
    );

    it.effect(
      "create_threads refuses a coordinator's chat without a limit and saves the rest",
      () =>
        withCoordinator((service, orchestrator) =>
          Effect.gen(function* () {
            const target = { model: "gpt-5.4" };
            const refused = yield* service
              .createThreads(scope, { threads: [{ target, driverBudgetUsd: 5 }, { target }] })
              .pipe(Effect.flip);
            assert.equal(refused.code, "invalid_request");
            assert.match(refused.message, /^Set driverBudgetUsd: /);
            assert.equal(yield* orchestrator.countThreads(), 1);

            const { threads } = yield* service.createThreads(scope, {
              threads: [
                { target, driverBudgetUsd: 5 },
                { target, driverBudgetUsd: 0 },
              ],
            });
            assert.match(threads[0]?.usualCost ?? "", /\(0 of the 10 needed\)/);
            assert.equal(threads[1]?.usualCost, undefined);
            const store = yield* CoordinatorStore.CoordinatorStore;
            const launches = yield* Effect.forEach(threads, ({ threadId }) =>
              readLaunch(store, threadId),
            );
            const watched = yield* Effect.forEach(threads, ({ threadId }) =>
              DriverBudgets.use((budgets) => budgets.planned(threadId)).pipe(
                Effect.provide(Budgets.layer),
                Effect.provideService(CoordinatorStore.CoordinatorStore, store),
              ),
            );
            assert.deepEqual(
              watched.map((budget) => budget?.highUsd),
              [5, 0],
            );
            assert.deepEqual(
              launches.map((launch) => [launch?.launcherThreadId, launch?.budgetUsd]),
              [
                [parentThreadId, 5],
                [parentThreadId, 0],
              ],
            );
          }).pipe(
            Effect.provide(
              Layer.mergeAll(CoordinatorStore.layer, UsageLedgerStore.layer).pipe(
                Layer.provide(SqlitePersistence.layerMemory),
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-usual-cost-" }).pipe(
                    Layer.provideMerge(NodeServices.layer),
                  ),
                ),
              ),
            ),
          ),
        ),
    );

    it.effect("create_threads keeps a quoted model over the agreed-plan default", () =>
      withCoordinator((service) =>
        Effect.gen(function* () {
          const quote = "Use Opus for the report.";
          const result = yield* service.createThreads(scope, {
            threads: [
              {
                target: { providerInstanceId: reviewId, model: "opus" },
                work: "agreed-plan",
                modelFromPerson: quote,
                driverBudgetUsd: 5,
              },
            ],
          });
          const [thread] = (yield* encodeCreatedThreads(result)).threads;
          assert.equal(thread?.model, "opus");
          assert.equal(thread?.modelFromPerson, quote);
          assert.equal(
            thread?.modelReason,
            "Used opus because the caller quoted the person's model choice.",
          );
        }),
      ),
    );

    it.effect("create_threads refuses a missing work model before creating a thread", () =>
      withCoordinator((service, orchestrator) =>
        Effect.gen(function* () {
          const error = yield* service
            .createThreads(scope, {
              threads: [
                {
                  target: { providerInstanceId: spareId, model: "opus" },
                  work: "agreed-plan",
                  driverBudgetUsd: 5,
                },
              ],
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "model_unavailable");
          assert.match(
            error.message,
            /^Model claude-sonnet-.* is not advertised by provider claude-spare\./,
          );
          assert.equal(yield* orchestrator.countThreads(), 1);
        }),
      ),
    );

    it.effect.each([
      { name: "named without work", target: { profile: "reviewer" } },
      {
        name: "selected by instance for an agreed plan",
        target: { providerInstanceId: reviewId },
        work: "agreed-plan",
      },
    ] as const)("create_threads keeps the saved profile $name", ({ name: _, ...entry }) =>
      withCoordinator((service, orchestrator) =>
        Effect.gen(function* () {
          const request = {
            clientRequestId: "profile-choice",
            threads: [{ ...entry, driverBudgetUsd: 5 }],
          };
          const created = yield* service.createThreads(scope, request);
          const child = yield* orchestrator.getThreadProjection(created.threads[0]!.threadId);
          assert.deepEqual(child.thread.modelSelection, reviewerSelection);
          assert.deepEqual(yield* service.createThreads(scope, request), created);
        }),
      ),
    );

    it.effect.each([
      { instanceId: reviewId, effort: "high", expected: "high" },
      { instanceId: reviewId, effort: "max", expected: "xhigh" },
      { instanceId: spareId, effort: "high", expected: "high" },
    ])(
      "create_threads inherits Opus effort $effort up to the cap on $instanceId",
      ({ instanceId, effort, expected }) =>
        withCoordinator(
          (service, orchestrator) =>
            Effect.gen(function* () {
              const coordinator = {
                ...scope,
                thread: { ...scope.thread!, providerInstanceId: instanceId },
              };
              const result = yield* service.createThreads(coordinator, {
                threads: [
                  { target: { model: "opus" }, work: "analysis-or-decision", driverBudgetUsd: 5 },
                ],
              });
              const child = yield* orchestrator.getThreadProjection(result.threads[0]!.threadId);
              assert.deepEqual(child.thread.modelSelection, {
                instanceId,
                model: "opus",
                options: [{ id: "effort", value: expected }],
              });
            }),
          { instanceId, model: "opus", options: [{ id: "effort", value: effort }] },
        ),
    );

    it.effect("create_threads caps inherited effort when a quote or profile picks the model", () =>
      withCoordinator(
        (service, orchestrator) =>
          Effect.gen(function* () {
            const coordinator = {
              ...scope,
              thread: { ...scope.thread!, providerInstanceId: reviewId },
            };
            const quote = {
              target: { model: "opus" },
              modelFromPerson: "Use Opus for the report.",
              driverBudgetUsd: 5,
            };
            const created = yield* service.createThreads(coordinator, {
              threads: [
                quote,
                { target: { profile: "reviewer" }, driverBudgetUsd: 5 },
                {
                  ...quote,
                  target: { ...quote.target, options: [{ id: "effort", value: "max" }] },
                },
              ],
            });
            const children = yield* Effect.forEach(created.threads, ({ threadId }) =>
              orchestrator.getThreadProjection(threadId),
            );
            assert.deepEqual(
              children.map(({ thread }) => thread.modelSelection.options),
              [
                [{ id: "effort", value: "xhigh" }],
                [{ id: "effort", value: "xhigh" }],
                [{ id: "effort", value: "max" }],
              ],
            );
          }),
        { instanceId: reviewId, model: "opus", options: [{ id: "effort", value: "max" }] },
        {
          providerInstances: {
            ...configured.providerInstances,
            [reviewId]: {
              driver: claude,
              enabled: true,
              delegateProfile: { name: "reviewer", model: "opus" },
            },
          },
        },
      ),
    );

    it.effect(
      "create_threads preserves inherited effort when all requested options are filtered",
      () =>
        withCoordinator(
          (service, orchestrator) =>
            Effect.gen(function* () {
              const coordinator = {
                ...scope,
                thread: { ...scope.thread!, providerInstanceId: reviewId },
              };
              const shared = { work: "analysis-or-decision", driverBudgetUsd: 5 } as const;
              const created = yield* service.createThreads(coordinator, {
                threads: [
                  {
                    ...shared,
                    target: { model: "opus", options: [{ id: "unsupported", value: true }] },
                  },
                  { ...shared, target: { model: "opus", options: [] } },
                ],
              });
              const children = yield* Effect.forEach(created.threads, ({ threadId }) =>
                orchestrator.getThreadProjection(threadId),
              );
              assert.deepEqual(
                children.map(({ thread }) => thread.modelSelection.options),
                [[{ id: "effort", value: "high" }], []],
              );
            }),
          { instanceId: reviewId, model: "opus", options: [{ id: "effort", value: "high" }] },
        ),
    );

    it.effect("create_threads reads a named profile, has no role default, and still retries", () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-profile-threads");
        const providers = [codexSnapshot, claudeSnapshot(reviewId)];
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create threads.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const refusal = (threads: ReadonlyArray<{ readonly target?: OrchestratorMcpTarget }>) =>
            service.createThreads(scope, { threads }).pipe(
              Effect.flip,
              Effect.map(({ code, message }) => ({ code, message })),
            );
          assert.deepEqual(yield* refusal([{ target: { profile: "reviewer" } }, {}]), {
            code: "invalid_request",
            message:
              'Nothing was started: pass threads[1].target.model, for example "gpt-5.4", the model this thread runs. orchestrator_capabilities lists others.',
          });
          assert.deepEqual(
            yield* refusal([{ target: { model: "gpt-5.4" } }, { target: { profile: "auditor" } }]),
            {
              code: "invalid_request",
              message:
                'Nothing was started: no delegate profile is named "auditor". Configured profiles: reviewer, tester.',
            },
          );
          assert.deepEqual(
            yield* refusal([
              {
                target: {
                  profile: "reviewer",
                  environmentId: EnvironmentId.make("environment:linked"),
                },
              },
            ]),
            {
              code: "invalid_request",
              message:
                "Nothing was started: delegate profiles are local to this server, so target.profile cannot be used with target.environmentId. Pass target.model instead; orchestrator_capabilities with this environmentId lists models.",
            },
          );

          const request = {
            threads: [
              { target: { profile: "reviewer" } },
              { target: { profile: "reviewer", model: "sonnet" } },
            ],
            clientRequestId: "profile-threads",
          };
          const created = yield* service.createThreads(scope, request);
          const selections = yield* Effect.forEach(created.threads, ({ threadId }) =>
            orchestrator
              .getThreadProjection(threadId)
              .pipe(Effect.map(({ thread }) => thread.modelSelection)),
          );
          assert.deepEqual(selections, [
            reviewerSelection,
            { instanceId: reviewId, model: "sonnet" },
          ]);
          const delegation = {
            task: "Check the change.",
            target: { profile: "reviewer", model: "sonnet" },
            clientRequestId: "profile-task",
          };
          const delegated = yield* service.delegateTask(scope, delegation);
          const profileOnly = {
            task: "Check the design.",
            target: { profile: "reviewer" },
            clientRequestId: "profile-only-task",
          };
          const delegatedByProfile = yield* service.delegateTask(scope, profileOnly);
          const instanceOnly = {
            task: "Check the tests.",
            target: { providerInstanceId: reviewId },
            clientRequestId: "instance-only-task",
          };
          const delegatedByInstance = yield* service.delegateTask(scope, instanceOnly);
          const explicit = {
            task: "Check the docs.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            clientRequestId: "explicit-task",
          };
          const delegatedExplicitly = yield* service.delegateTask(scope, explicit);
          assert.isNotNull(delegatedExplicitly.childThreadId);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("child:stop"),
            threadId: delegatedExplicitly.childThreadId!,
          });
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("child:switch"),
            threadId: delegatedExplicitly.childThreadId!,
            modelSelection: { instanceId: reviewId, model: "sonnet" },
          });
          assert.equal(
            (yield* service.delegateTask(scope, explicit)).taskId,
            delegatedExplicitly.taskId,
          );

          yield* settings.updateSettings({
            providerInstances: {
              ...configured.providerInstances,
              [reviewId]: {
                driver: claude,
                enabled: true,
                delegateProfile: { ...reviewer, model: "retired-model" },
              },
            },
          });
          assert.equal(
            (yield* service.delegateTask(scope, profileOnly)).taskId,
            delegatedByProfile.taskId,
          );
          assert.equal(
            (yield* service.delegateTask(scope, instanceOnly)).taskId,
            delegatedByInstance.taskId,
          );

          yield* settings.updateSettings({
            providerInstances: {
              [codexInstanceId]: { driver: codex, enabled: true },
              [reviewId]: { driver: claude, enabled: true },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, request), created);
          providers.splice(1, 1);
          assert.deepEqual(yield* service.createThreads(scope, request), created);
          assert.equal((yield* service.delegateTask(scope, delegation)).taskId, delegated.taskId);
          assert.equal(
            (yield* service.delegateTask(scope, profileOnly)).taskId,
            delegatedByProfile.taskId,
          );
          assert.equal(
            (yield* service.delegateTask(scope, instanceOnly)).taskId,
            delegatedByInstance.taskId,
          );
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            parent.subagents.map(({ id }) => id).toSorted(),
            [delegated, delegatedByProfile, delegatedByInstance, delegatedExplicitly]
              .map(({ taskId }) => taskId)
              .toSorted(),
          );
        }).pipe(
          Effect.provide(
            layerIsolatedMcpEnvironment({
              name: "mcp-profile-threads",
              runtimePolicyOverride: { cwd },
              adapters: [
                makeStubAdapter(codexInstanceId, codex),
                makeStubAdapter(reviewId, claude),
              ],
              settings: configured,
              providers,
            }),
          ),
        );
      }),
    );
  });

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ModelSelection["options"],
      ) => {
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: agentId,
          driver: ProviderDriverKind.make("acpRegistry"),
          model: "default",
          status: "running",
        });
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ model: "default", options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                {
                  ...providerSnapshot({
                    instanceId: agentId,
                    driver: ProviderDriverKind.make("acpRegistry"),
                    model: "default",
                  }),
                  models: [
                    {
                      slug: "default",
                      name: "Default",
                      isCustom: false,
                      capabilities: {
                        optionDescriptors: [
                          {
                            id: "_t3/session-mode",
                            label: "Mode",
                            type: "select",
                            role: "mode",
                            options: [
                              { id: "ask", label: "Ask" },
                              { id: "yolo", label: "YOLO" },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
              adapterInstanceIds: [agentId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  assertProviderInstanceEnabled: () => Effect.void,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  describe("taskPrompt", () => {
    // Providers run a prompt as a native slash command only when it starts with one.
    it("keeps a leading slash command first when the task has a role", () => {
      const prompt = taskPrompt({ task: "/echo-probe alpha", role: "research" });
      assert.isTrue(prompt.startsWith("/echo-probe alpha"), JSON.stringify(prompt));
    });
  });
});

const linkedCoordinator: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-lookup"),
  requestNamespace: "client:other-coordinator",
  thread: undefined,
  client: {
    sessionId: "other-coordinator",
    label: "Other",
    access: "full-access",
    linked: true,
    senderThread: {
      environmentId: EnvironmentId.make("environment:other"),
      threadId: ThreadId.make("thread:other-coordinator"),
      title: "Coordinator",
    },
    senderCoordinates: true,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const coordinates = (coordinator: ThreadId) => ({
  batch: () => Effect.succeed(null),
  coordinates: (threadId: ThreadId) => Effect.succeed(threadId === coordinator),
});

const chiefFixture = Effect.gen(function* () {
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const local = server(cwd, "desk", `${cwd}/chief.sqlite`);
  const control = { full: false, unreadable: false, coordinatorOffers: 0 };
  const gate = Gate.AgentMessageGate.of({
    chief: null,
    batch: () =>
      Effect.sync(() => {
        control.coordinatorOffers++;
        return null;
      }),
    coordinates: () => Effect.succeed(false),
  });
  const threads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
      ...real,
      receiptOf: (id: CommandId) => {
        if (!control.unreadable) return real.receiptOf!(id);
        control.unreadable = false;
        return Effect.succeed("unknown" as const);
      },
    })),
  );
  const storage = Layer.effect(
    CoordinatorStore.CoordinatorStore,
    Effect.map(CoordinatorStore.CoordinatorStore, (store) =>
      CoordinatorStore.CoordinatorStore.of({
        ...store,
        putRecord: (row) =>
          control.full && row.kind === "chief-held"
            ? Effect.fail(new PersistenceSqlError({ operation: "write held message" }))
            : store.putRecord(row),
      }),
    ),
  );
  const live = Layer.merge(ChiefHold.layer, OrchestratorMcpService.layer).pipe(
    Layer.provideMerge(ChiefService.layer),
    Layer.provideMerge(Layer.succeed(Chief.ChiefCards, ChiefCards.unavailable)),
    Layer.provideMerge(Layer.merge(ChiefDirectory.layer, ChiefRecords.layer)),
    Layer.provideMerge(Directory.layer),
    Layer.provideMerge(Layer.merge(threads, storage)),
    Layer.provideMerge(local.layer),
  );
  const context = yield* Layer.build(live).pipe(Effect.provideService(Gate.AgentMessageGate, gate));
  yield* local.create(chief).pipe(Effect.provideContext(context));
  const mcp = Context.get(context, OrchestratorMcpService.OrchestratorMcpService);
  const service = Context.get(context, Chief.ChiefService);
  const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
  const settings = Context.get(context, ServerSettings.ServerSettingsService);
  const records = Context.get(context, CoordinatorStore.CoordinatorStore);
  const scope = { ...linkedCoordinator, environmentId: EnvironmentId.make("desk") };
  const send = (clientRequestId: string, message: string, mode?: "queue" | "steer") =>
    mcp
      .sendToThread(scope, { threadId: chief, clientRequestId, message, ...(mode ? { mode } : {}) })
      .pipe(Effect.provideService(Gate.AgentMessageGate, gate));
  const write = (text: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`write:${text}`),
      threadId: chief,
      messageId: MessageId.make(`person:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  const mark = () =>
    gate.chief!.mark({
      callerThreadId: chief,
      text: "Investigate this.",
      targets: [scope.client!.senderThread!],
    });
  const read = orchestrator.getThreadProjection(chief);
  const replyQueued = until(
    (event) =>
      event.type === "run.created" &&
      event.payload.userMessageId.startsWith("chief-tell:chief:reply-for-person:"),
  ).pipe(Effect.provideContext(context));
  return {
    gate,
    control,
    context,
    local,
    service,
    settings,
    orchestrator,
    records,
    read,
    scope,
    send,
    mark,
    write,
    mcp,
    replyQueued,
  };
});

it.effect(
  "replays held sends before the coordinator gate across delivery, quiet changes and a move",
  () =>
    Effect.gen(function* () {
      const f = yield* chiefFixture;
      const original = yield* f.send("request", "Only once", "steer");
      assert.equal(original.delivery, "batched");
      const repeat = Effect.gen(function* () {
        assert.deepEqual(yield* f.send("request", "Only once"), original);
        const refused = yield* f.send("request", "A different message").pipe(Effect.flip);
        assert.equal(refused.code, "invalid_request");
        assert.include(refused.message, "already used for a different message");
      });
      yield* repeat;
      assert.equal(f.control.coordinatorOffers, 0);
      assert.isEmpty((yield* f.read).messages);
      yield* TestClock.adjust("10 minutes");
      yield* until((event) => event.type === "run.created" && event.threadId === chief).pipe(
        Effect.provideContext(f.context),
      );
      yield* repeat;
      yield* f.service.update({ quiet: false });
      yield* repeat;
      const direct = yield* f.send("direct", "Sent while off", "queue");
      assert.equal(direct.delivery, "queued");
      yield* f.service.update({ quiet: true });
      yield* repeat;
      f.control.unreadable = true;
      const unknown = yield* f.send("direct", "Sent while off", "queue").pipe(Effect.flip);
      assert.equal(
        unknown.message,
        "RuCode could not check whether this message already arrived. Send it again with the same clientRequestId.",
      );
      assert.equal((yield* f.send("direct", "Sent while off", "queue")).runId, direct.runId);
      const changed = yield* f.send("direct", "Different", "queue").pipe(Effect.flip);
      assert.include(changed.message, "already used for a different message");
      const replacement = ThreadId.make("replacement");
      yield* f.local.create(replacement).pipe(Effect.provideContext(f.context));
      yield* f.settings.updateSettings({ chiefThreadId: replacement });
      yield* repeat;
      yield* TestClock.adjust("15 minutes");
      const messages = (yield* f.read).messages;
      assert.lengthOf(messages, 2);
      assert.include(messages[0]!.text, "Only once");
      assert.equal(messages[1]!.text, "Sent while off");
      assert.isEmpty((yield* f.orchestrator.getThreadProjection(replacement)).messages);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a report reaches Chief once, whether or not a linked server wrote it into the text",
  () =>
    Effect.gen(function* () {
      const f = yield* chiefFixture;
      const ask = (message: string, withoutAnswer?: string) =>
        f.mcp
          .sendToThread(f.scope, {
            threadId: chief,
            clientRequestId: "question",
            message,
            report: {
              kind: "question",
              headline: "May I merge?",
              details: [{ title: "Checks", text: "all pass" }],
              ...(withoutAnswer === undefined ? {} : { withoutAnswer }),
            },
          })
          .pipe(Effect.provideService(Gate.AgentMessageGate, f.gate));
      const refused = yield* ask("Both checks pass.").pipe(Effect.flip);
      assert.equal(refused.code, "invalid_request");
      assert.include(refused.message, "Nothing, I'll wait");

      const sent = yield* ask("Both checks pass.", "Nothing, I'll wait");
      const forwarded =
        "Question: May I merge?\nWithout an answer: Nothing, I'll wait\n\nBoth checks pass.\n\nDetail · Checks\nall pass";
      assert.deepEqual(yield* ask(forwarded, "Nothing, I'll wait"), sent);

      const held = Option.getOrThrow(yield* f.records.getRecord("chief-held", sent.messageId));
      assert.equal(held.body.text, "Both checks pass.");
      assert.include(JSON.stringify(held.body.report), "May I merge?");
    }).pipe(Effect.provide(NodeServices.layer)),
);

const chiefAttachments = Effect.fn("test.chiefAttachments")(function* (
  f: Pick<Effect.Success<typeof chiefFixture>, "context" | "scope" | "gate">,
) {
  const toolkit = yield* Layer.build(
    McpHttpServer.layerAttachmentToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.merge(AssetSigner.layer, DocumentText.layer)),
    ),
  ).pipe(Effect.provideContext(f.context));
  const mcp = Context.get(toolkit, McpServer.McpServer);
  const clientInfo = { name: "test", version: "1" };
  const client = McpSchema.McpServerClient.of({
    clientId: 1,
    clientCapabilities: {},
    clientInfo,
    protocolVersion: "2025-06-18",
    initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
    getClient: Effect.die("unused"),
  });
  const call = (name: string, args: Record<string, unknown>) =>
    mcp
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext, f.scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(Gate.AgentMessageGate, f.gate),
      );
  const { attachmentsDir } = Context.get(f.context, ServerConfig.ServerConfig);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("test.prepareChiefAttachment")(function* (
    clientRequestId: string,
    message: string,
  ) {
    const upload = { type: "image", name: "diagram.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    assert.isFalse(prepared.isError);
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    return {
      send: call("t3_thread_send_attachments", {
        threadId: chief,
        clientRequestId,
        message,
        attachments: [{ ...upload, id: attachmentId }],
      }),
    };
  });
});

it.effect("delivers a Chief attachment send behind earlier text from the same chat", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    const other: McpInvocationScope = {
      ...f.scope,
      requestNamespace: "client:other",
      client: {
        ...f.scope.client!,
        senderThread: { ...f.scope.client!.senderThread!, threadId: ThreadId.make("other-chat") },
      },
    };
    assert.equal((yield* f.send("first", "First update")).delivery, "batched");
    assert.equal(
      (yield* f.mcp
        .sendToThread(other, { threadId: chief, message: "Unrelated update" })
        .pipe(Effect.provideService(Gate.AgentMessageGate, f.gate))).delivery,
      "batched",
    );
    assert.equal((yield* f.send("second", "Second update")).delivery, "batched");

    const prepare = yield* chiefAttachments(f);
    const { send: sendAttachment } = yield* prepare("attachment", "Here is the diagram");
    const sent = yield* sendAttachment;
    assert.isFalse(sent.isError, JSON.stringify(sent.content));
    assert.deepEqual((yield* sendAttachment).structuredContent, sent.structuredContent);

    const { messages } = yield* f.read;
    assert.lengthOf(messages, 2);
    assert.match(messages[0]!.text, /First update[\s\S]+Second update/);
    assert.notInclude(messages[0]!.text, "Unrelated update");
    assert.equal(messages[1]!.text, "Here is the diagram");
    assert.equal(messages[1]!.attachments[0]?.name, "diagram.png");
    const stillHeld = yield* f.records.listRecords({
      kind: "chief-held",
      status: "held",
      limit: -1,
    });
    assert.deepEqual(
      stillHeld.map(({ body }) => body.text),
      ["Unrelated update"],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues a second attachment behind the first after held text starts Chief", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    const prepare = yield* chiefAttachments(f);
    assert.equal((yield* f.send("update", "Status update")).delivery, "batched");
    const firstAttachment = yield* prepare("first-attachment", "First diagram");
    const first = yield* firstAttachment.send;
    assert.isFalse(first.isError, JSON.stringify(first.content));
    const { turn } = yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    assert.include(turn.message.text, "Status update");
    const secondAttachment = yield* prepare("second-attachment", "Second diagram");
    const second = yield* secondAttachment.send;
    assert.isFalse(second.isError, JSON.stringify(second.content));

    const { runs, messages } = yield* f.read;
    const queued = runs.filter((run) => run.status === "queued");
    assert.deepEqual(
      queued.map((run) => messages.find((message) => message.id === run.userMessageId)?.text),
      ["First diagram", "Second diagram"],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues an attachment behind the same chat's oversized text", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    const prepare = yield* chiefAttachments(f);
    yield* f.write("Review the notes.");
    yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    const text = "Notes from the meeting. ".repeat(2_100);
    const long = yield* f.send("long-update", text);
    assert.equal(long.delivery, "queued");
    const record = Option.getOrThrow(yield* f.records.getRecord("chief-held", long.messageId));
    assert.equal(record.status, "passed");
    const attachment = yield* prepare("attachment", "Meeting diagram");
    const sent = yield* attachment.send;
    assert.isFalse(sent.isError, JSON.stringify(sent.content));

    const { runs, messages } = yield* f.read;
    const queued = runs.filter((run) => run.status === "queued");
    assert.lengthOf(queued, 2);
    assert.equal(queued[0]?.userMessageId, long.messageId);
    assert.equal(
      messages.find((message) => message.id === queued[1]?.userMessageId)?.text,
      "Meeting diagram",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("queues direct text behind the same chat's attachment when quiet ends", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    const prepare = yield* chiefAttachments(f);
    yield* f.send("update", "Status update");
    const attachment = yield* prepare("attachment", "Draft diagram");
    const sent = yield* attachment.send;
    assert.isFalse(sent.isError, JSON.stringify(sent.content));
    yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    yield* f.service.update({ quiet: false });

    const followUp = yield* f.send("follow-up", "The diagram is ready.");
    assert.equal(followUp.delivery, "queued");
    const { runs, messages } = yield* f.read;
    const queued = runs.filter((run) => run.status === "queued");
    assert.deepEqual(
      queued.map((run) => messages.find((message) => message.id === run.userMessageId)?.text),
      ["Draft diagram", "The diagram is ready."],
    );

    const other = yield* f.mcp
      .sendToThread(
        {
          ...f.scope,
          requestNamespace: "client:other-environment",
          client: {
            ...f.scope.client!,
            senderThread: {
              ...f.scope.client!.senderThread!,
              environmentId: EnvironmentId.make("other-environment"),
            },
          },
        },
        { threadId: chief, message: "An unrelated update." },
      )
      .pipe(Effect.provideService(Gate.AgentMessageGate, f.gate));
    assert.equal(other.delivery, "steered");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets a chat steer Chief after Stop pauses its earlier queued message", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    yield* f.service.update({ quiet: false });
    yield* f.write("Work in progress.");
    const running = yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    const queued = yield* f.send("queued", "An earlier update.", "queue");
    assert.equal(queued.delivery, "queued");

    yield* f.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId: chief,
    });
    const stopped = yield* f.read;
    assert.isTrue(stopped.runs.find((run) => run.id === queued.runId)?.queueHeld);
    const turn = stopped.providerTurns[0]!;
    yield* Queue.offer(running.events, {
      type: "provider_turn.updated",
      driver: chiefDriver,
      providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(running.events, {
      type: "turn.terminal",
      driver: chiefDriver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: running.turn.runOrdinal,
      status: "interrupted",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === running.turn.runId &&
        event.payload.status === "interrupted",
    ).pipe(Effect.provideContext(f.context));

    yield* f.orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("agent:resume"),
      threadId: chief,
      messageId: MessageId.make("agent:resume"),
      text: "Start a new turn.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* f.local.turn(chief, 2).pipe(Effect.provideContext(f.context));

    const next = yield* f.send("next", "A new update.");
    assert.equal(next.delivery, "steered");
    assert.isTrue((yield* f.read).runs.find((run) => run.id === queued.runId)?.queueHeld);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("delivers directly when saving the hold fails, then replays without a second send", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    f.control.full = true;
    const first = yield* f.send("fallback", "Do not lose this.");
    assert.notEqual(first.delivery, "batched");
    assert.isTrue(Option.isNone(yield* f.records.getRecord("chief-held", first.messageId)));
    f.control.full = false;
    assert.equal((yield* f.send("fallback", "Do not lose this.")).runId, first.runId);
    yield* TestClock.adjust("15 minutes");
    assert.deepEqual(
      (yield* f.read).messages.map((m) => m.text),
      ["Do not lose this."],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "queues a whole long message behind earlier messages, even on retry while Chief works",
  () =>
    Effect.gen(function* () {
      const f = yield* chiefFixture;
      yield* f.write("work");
      yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
      yield* f.send("one", "earlier");
      yield* f.send("two", "later");
      yield* f.mark();
      const text = "L".repeat(120_000);
      const first = yield* f.send("long", text);
      assert.equal(first.delivery, "queued");
      assert.equal((yield* f.send("long", text)).runId, first.runId);
      assert.include(
        (yield* f.send("long", "changed").pipe(Effect.flip)).message,
        "different message",
      );
      const record = Option.getOrThrow(yield* f.records.getRecord("chief-held", first.messageId));
      assert.equal(record.status, "passed");
      assert.equal(record.body.awaited, "person");
      yield* f.mark();
      yield* f.send("reply", "fresh answer");
      yield* TestClock.adjust("15 minutes");
      yield* f.replyQueued;
      const projection = yield* f.read;
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["running", "queued", "queued", "queued"],
      );
      const texts = projection.runs.map(
        (run) => projection.messages.find((message) => message.id === run.userMessageId)!.text,
      );
      assert.match(texts[1]!, /earlier[\s\S]+later/);
      assert.equal(texts[2], text);
      assert.include(texts[3]!, "fresh answer");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("Stop pauses an awaited reply and a person's next message releases it", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    yield* f.send("waiting", "ordinary");
    yield* f.write("first");
    const running = yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    assert.deepEqual(
      (yield* f.read).messages.map((m) => m.text),
      ["first"],
    );
    yield* f.mark();
    yield* f.send("answer", "awaited");
    yield* TestClock.adjust("15 minutes");
    yield* f.replyQueued;
    const before = yield* f.read;
    const queued = before.runs.find((run) => run.status === "queued")!;
    assert.notEqual(queued.id, running.turn.runId);
    assert.match(
      before.messages.find((m) => m.id === queued.userMessageId)!.text,
      /ordinary[\s\S]+awaited/,
    );
    yield* f.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId: chief,
    });
    const stopped = yield* f.read;
    assert.isTrue(stopped.runs.find((run) => run.id === queued.id)?.queueHeld);
    const turn = before.providerTurns[0]!;
    yield* Queue.offer(running.events, {
      type: "provider_turn.updated",
      driver: chiefDriver,
      providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(running.events, {
      type: "turn.terminal",
      driver: chiefDriver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: running.turn.runOrdinal,
      status: "interrupted",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === running.turn.runId &&
        event.payload.status === "interrupted",
    ).pipe(Effect.provideContext(f.context));
    yield* f.write("continue");
    const resumed = yield* f.read;
    assert.isNotTrue(resumed.runs.find((run) => run.id === queued.id)?.queueHeld);
    assert.lengthOf(
      resumed.messages.filter((m) => m.id === queued.userMessageId),
      1,
    );
    assert.isTrue(resumed.messages.some((m) => m.text === "continue" && m.createdBy === "user"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("Chief can restart its own chat with fresh context while quiet", () =>
  Effect.gen(function* () {
    const f = yield* chiefFixture;
    yield* f.write("work");
    yield* f.local.turn(chief).pipe(Effect.provideContext(f.context));
    const result = yield* f.mcp
      .sendToThread(
        {
          environmentId: EnvironmentId.make("desk"),
          requestNamespace: "provider:chief",
          thread: {
            threadId: chief,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        {
          threadId: ThreadId.make("self"),
          message: "Start over.",
          freshContext: true,
          clientRequestId: "self",
        },
      )
      .pipe(Effect.provideService(Gate.AgentMessageGate, f.gate));
    assert.equal(result.threadId, chief);
    assert.notEqual(result.delivery, "batched");
    assert.isTrue(Option.isNone(yield* f.records.getRecord("chief-held", result.messageId)));
    assert.isTrue((yield* f.read).messages.some((message) => message.text === "Start over."));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread lookup", (it) => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const service = (
    shells: ReadonlyArray<OrchestrationV2ThreadShell>,
    overrides: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
  ) =>
    layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          getThreadShell: (threadId) =>
            Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
          ...overrides,
        }),
    });

  it.effect(
    "batches coordinator sends once per request, including panel and an agent's fresh send, and dispatches other sends",
    () =>
      Effect.gen(function* () {
        const sender = liveThreadShell(ThreadId.make("thread:worker"));
        const target = liveThreadShell(bareId);
        const other = liveThreadShell(ThreadId.make("thread:other"));
        const sent = yield* Ref.make(0);
        const scope: McpInvocationScope = {
          ...client,
          client: undefined,
          thread: {
            threadId: sender.id,
            providerSessionId: "session",
            providerInstanceId: sender.providerInstanceId,
          },
        };
        const startedAt = yield* DateTime.now;
        const now = DateTime.formatIso(startedAt);
        const lapsesAt = DateTime.add(startedAt, { minutes: 10 });
        const batchedUntil = DateTime.formatIso(DateTime.subtract(lapsesAt, { minutes: 1 }));
        /* oxlint-disable t3code/no-mock-soup-in-tests -- the real coordinator needs a whole running server; the batching rules and scheduler under test are real. */
        const dependencies = Layer.mergeAll(
          Layer.mock(CoordinatorRegistry)({
            coordinatorThreadId: Effect.succeed(target.id),
            record: (threadId) =>
              Effect.fail(new CoordinatorError({ reason: "not_found", detail: threadId })),
          }),
          Layer.mock(CoordinatorCalls)({ routeQuestions: () => {} }),
          Layer.mock(CoordinatorGrant)({}),
          Layer.mock(DispatchFeedIngest)({}),
          Layer.mock(StandingOrders)({}),
          Layer.mock(WakeInputs)({}),
          Layer.mock(WakeDelivery)({}),
          Layer.mock(CacheWindowSource)({
            read: () =>
              Effect.succeed({
                value: {
                  windowSeconds: 3600,
                  lastModelCallAt: now,
                  lapsesAt: DateTime.formatIso(lapsesAt),
                },
                source: "assumed",
                observedAt: now,
                budgetSeconds: null,
              }),
          }),
        );
        /* oxlint-enable t3code/no-mock-soup-in-tests */
        const install = Gate.layerInstall.pipe(
          Layer.provideMerge(rulesLayer),
          Layer.provideMerge(schedulerLayer),
          Layer.provide(dependencies),
          Layer.provide(CoordinatorStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        );
        yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const input = {
            threadId: target.id,
            message: "first\n  second",
            clientRequestId: "retry",
          };
          const [first, retry] = yield* Effect.all(
            [mcp.sendToThread(scope, input), mcp.sendToThread(scope, input)],
            { concurrency: 2 },
          );
          const batched = yield* decodeSend(first);
          assert.equal(batched.delivery, "batched");
          assert.isFalse("runId" in batched);
          assert.isFalse("status" in batched);
          assert.deepEqual(retry, batched);
          if (batched.delivery === "batched")
            assert.include(batched.note!, `${batchedUntil.slice(11, 16)}Z`);
          yield* mcp.sendToThread(
            {
              ...client,
              client: {
                ...client.client!,
                linked: true,
                label: "Work",
                senderThread: {
                  environmentId: EnvironmentId.make("work"),
                  threadId: other.id,
                  title: "Remote",
                },
              },
            },
            { threadId: target.id, message: input.message },
          );
          assert.equal(yield* Ref.get(sent), 0);
          const rules = yield* WakeRules;
          yield* rules.setEffect({ kind: "person" }, "agent-message", "panel");
          const resumed = yield* mcp.sendToThread(scope, input);
          assert.equal(resumed.messageId, batched.messageId);
          assert.equal(resumed.delivery, "batched");
          const panel = { ...input, message: "panel message", clientRequestId: "panel" };
          assert.equal((yield* mcp.sendToThread(scope, panel)).delivery, "batched");
          assert.equal(yield* Ref.get(sent), 0);
          assert.equal(
            (yield* mcp.sendToThread(scope, {
              ...input,
              clientRequestId: "other",
              threadId: other.id,
            })).delivery,
            "started",
          );
          assert.equal(
            (yield* mcp.sendToThread(scope, {
              ...input,
              clientRequestId: "fresh",
              freshContext: true,
            })).delivery,
            "batched",
          );
          assert.equal(yield* Ref.get(sent), 1);
          const items = yield* (yield* WakeScheduler).pending;
          assert.lengthOf(items, 4);
          assert.equal(items[0]?.message?.senderThreadId, sender.id);
          assert.equal(items[0]?.message?.text, input.message);
          assert.deepEqual(items[1]?.message, {
            senderThreadId: other.id,
            senderTitle: "Remote",
            environmentLabel: "Work",
            text: input.message,
          });
          assert.deepEqual(items[2]?.message, { ...items[0]?.message, text: panel.message });
          // A restart could stop a turn waiting on the person, and the other two queue a new turn.
          for (const [clientRequestId, extra] of [
            ["restart", { mode: "restart" }],
            ["fresh-steer", { mode: "steer", freshContext: true }],
            ["result-steer", { mode: "steer", outputSchema: { type: "object" } }],
          ] as const)
            assert.equal(
              (yield* mcp.sendToThread(linkedCoordinator, { ...input, ...extra, clientRequestId }))
                .delivery,
              "batched",
              clientRequestId,
            );
          assert.equal(yield* Ref.get(sent), 1);
        }).pipe(
          Effect.provide(
            Layer.merge(
              install,
              service([sender, target, other], {
                getThreadRecords: () => Effect.succeed(idleThreadProjection(sender)),
                getProjectThreadRecords: ({ threadId }) =>
                  Effect.succeed(idleThreadProjection(threadId === target.id ? target : other)),
                sendToThread: () =>
                  Ref.update(sent, (n) => n + 1).pipe(
                    Effect.as({
                      dispatch: emptyDispatchResult,
                      delivery: "started",
                      run: { id: RunId.make("run:1"), status: "running" },
                    } as ThreadManagementService.ThreadManagementSendResult),
                  ),
              }),
            ),
          ),
        );
      }).pipe(
        Effect.provideService(Gate.AgentMessageGate, {
          batch: () => Effect.succeed(null),
          coordinates: () => Effect.succeed(false),
        }),
      ),
  );

  it.effect('sends to the calling thread as "self", and refuses it from a client', () => {
    const caller = liveThreadShell(ThreadId.make("thread:caller"));
    const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const input = { threadId: ThreadId.make("self"), message: "Go on.", freshContext: true };
      const sent = yield* mcp.sendToThread(
        {
          ...client,
          client: undefined,
          thread: {
            threadId: caller.id,
            providerSessionId: "session",
            providerInstanceId: caller.providerInstanceId,
          },
        },
        input,
      );
      assert.equal(sent.threadId, caller.id);
      assert.deepEqual(
        sends.map(({ threadId }) => threadId),
        [caller.id],
      );
      const refused = yield* mcp.sendToThread(client, input).pipe(Effect.flip);
      assert.equal(refused.code, "thread_credential_required");
    }).pipe(
      Effect.provide(
        service([caller], {
          getThreadRecords: () => Effect.succeed(idleThreadProjection(caller)),
          getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(caller)),
          sendToThread: (input) =>
            Effect.sync(() => sends.push(input)).pipe(
              Effect.as({
                dispatch: emptyDispatchResult,
                delivery: "started",
                run: { id: RunId.make("run:1"), status: "running" },
              } as ThreadManagementService.ThreadManagementSendResult),
            ),
        }),
      ),
    );
  });

  it.effect.each([
    ["coordinator", linkedCoordinator],
    [
      "Chief",
      {
        ...linkedCoordinator,
        client: { ...linkedCoordinator.client!, senderCoordinates: false, senderChief: true },
      },
    ],
  ] as const)("queues a linked %s's steer behind a coordinator's open question", ([, scope]) => {
    const busy = liveThreadShell(ThreadId.make("thread:asking-coordinator"));
    const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const sent = yield* mcp.sendToThread(scope, {
        threadId: busy.id,
        message: "Now.",
        mode: "steer",
      });
      assert.equal(sent.delivery, "queued");
      assert.deepEqual(
        sends.map((input) => input.mode),
        ["steer", "queue"],
      );
      assert.equal(sends[0]!.commandId, sends[1]!.commandId);
    }).pipe(
      Effect.provide(
        service([busy], {
          getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(busy)),
          sendToThread: (input) =>
            input.mode === "steer"
              ? Effect.sync(() => sends.push(input)).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new Orchestrator.OrchestratorSteerBlockedByQuestionError({
                        commandId: input.commandId,
                        threadId: busy.id,
                        requestIds: [],
                      }),
                    ),
                  ),
                )
              : Effect.sync(() => sends.push(input)).pipe(
                  Effect.as({
                    dispatch: emptyDispatchResult,
                    delivery: "queued",
                    run: { id: RunId.make("run:1"), status: "queued" },
                  } as ThreadManagementService.ThreadManagementSendResult),
                ),
        }),
      ),
      Effect.provideService(Gate.AgentMessageGate, coordinates(busy.id)),
    );
  });

  it.effect("names the threads a thread was handed off from and to when read", () =>
    Effect.gen(function* () {
      const handedOffFrom = {
        environmentId: EnvironmentId.make("environment:laptop"),
        threadId: ThreadId.make("thread:wrote-the-file"),
        title: "Wrote the file",
        file: "/home/me/.t3/handoffs/2026-12-07-auth.md",
      };
      const handedOffTo = {
        environmentId: client.environmentId,
        threadId: ThreadId.make("thread:continued"),
        title: "Continued",
      };
      const middle = {
        ...liveThreadShell(ThreadId.make("thread:middle")),
        handedOffFrom,
        handedOffTo,
      };
      const plain = liveThreadShell(ThreadId.make("thread:plain"));
      for (const [shell, expected] of [
        [middle, { handedOffFrom, handedOffTo }],
        [plain, {}],
      ] as const) {
        const read = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.readThread(client, { threadId: shell.id });
        }).pipe(
          Effect.provide(
            service([shell], {
              getThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
              getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
              getRunCount: () => Effect.succeed(0),
              getTimelinePage: () =>
                Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
            }),
          ),
        );
        assert.deepStrictEqual(
          { handedOffFrom: read.thread.handedOffFrom, handedOffTo: read.thread.handedOffTo },
          { handedOffFrom: undefined, handedOffTo: undefined, ...expected },
        );
        assert.equal("handedOffFrom" in read.thread, "handedOffFrom" in expected);
      }
    }),
  );

  it.effect("still reads a thread whose session ids cannot be loaded", () =>
    Effect.gen(function* () {
      const shell = liveThreadShell(bareId);
      const row = {
        position: 0,
        visibility: "local",
        sourceThreadId: shell.id,
        sourceItemId: TurnItemId.make("item:kept"),
        item: {
          type: "reasoning",
          runId: null,
          status: "completed",
          title: null,
          text: "Kept message.",
          updatedAt: shell.updatedAt,
        },
      } as unknown as OrchestrationV2ProjectedTurnItem;
      const read = yield* Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* mcp.readThread(client, { threadId: shell.id });
      }).pipe(
        Effect.provide(
          service([shell], {
            getThreadRecords: (threadId, fields) =>
              fields.some((field) => field === "providerThreads")
                ? Effect.fail(new OrchestratorProjectionError({ threadId }))
                : Effect.succeed(idleThreadProjection(shell)),
            getProjectThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
            getRunCount: () => Effect.succeed(0),
            getTimelinePage: () =>
              Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          }),
        ),
      );
      assert.deepStrictEqual(
        read.items.map((item) => item.text),
        ["Kept message."],
      );
      assert.notProperty(read.thread, "sessionIds");
    }),
  );

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp
        .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
        .pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
    }).pipe(
      Effect.provide(
        layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: () => Effect.die("Unauthorized target access"),
            }),
        }),
      ),
    ),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread list", (it) => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ): OrchestrationV2ThreadShell => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed",
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent",
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command", awaited: true },
        ]
      : [],
  });
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    shell("thread:a-snoozed", "project:a", true),
    {
      ...shell("thread:a-awake", "project:a", false),
      handedOffFrom: {
        environmentId: EnvironmentId.make("environment:laptop"),
        threadId: ThreadId.make("thread:wrote-the-file"),
        title: "Wrote the file",
        file: "/tmp/handoffs/2026-12-07-auth.md",
      },
      handedOffTo: {
        environmentId: EnvironmentId.make("environment:thread-list"),
        threadId: ThreadId.make("thread:continued"),
        title: "Continued",
      },
      title: "Re\u0301sume\u0301 parser fix",
    },
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
  ];
  const activePage =
    (
      threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    ): ThreadManagementService.ThreadManagementService["Service"]["listActiveThreadPage"] =>
    ({ projectId, cursor, limit }) => {
      const active = threads.filter(
        (thread) =>
          thread.archivedAt === null && (projectId === null || thread.projectId === projectId),
      );
      return Effect.succeed({
        total: active.length,
        threads: active.slice(cursor, cursor + limit),
      });
    };
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorMcp({
    wrapThreads: (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        listActiveThreadPage: activePage(shells),
        listProjectThreads: (input) =>
          Effect.succeed(
            shells.filter(
              (thread) =>
                (input.projectId === undefined || thread.projectId === input.projectId) &&
                (thread.archivedAt !== null) === (input.archived === true) &&
                (!input.liveCandidatesOnly || isLiveSubagentShell(thread)),
            ),
          ),
        readShellSnapshot: (options) => {
          const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
          shellRequests.push(threadIds);
          const requested = shells.filter((thread) => threadIds.includes(thread.id));
          return Effect.succeed(Effect.succeed(makeShellSnapshot(requested)));
        },
      }),
    wrapProjects: (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) =>
          shells.some((thread) => thread.projectId === id)
            ? Effect.succeedSome(makeProject({ id, title: id, workspaceRoot: `/projects/${id}` }))
            : Effect.succeedNone,
      }),
  });

  it.effect("keeps workflow steps out of filtered thread lists", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const title = "Workflow listing";
      for (const step of [false, true]) {
        const id = step ? "workflow-step" : "ordinary";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: ThreadId.make(`thread:${id}`),
          projectId: ProjectId.make("project:workflow"),
          title,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
          ...(step
            ? {
                workflowRun: {
                  environmentId: client.environmentId,
                  runId: "run-1",
                  workflow: "fix",
                  step: "write",
                },
              }
            : {}),
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
      });
      assert.deepStrictEqual(
        listed.threads.map((row) => row.threadId),
        ["thread:ordinary"],
      );
      assert.equal(listed.total, 1);
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          [ThreadId.make("thread:a-snoozed"), ProjectId.make("project:a")],
          [ThreadId.make("thread:b-snoozed"), ProjectId.make("project:b")],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("keeps tied archived threads on separate pages", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const ids = [ThreadId.make("thread:archive-Z"), ThreadId.make("thread:archive-a")];
      for (const id of ids) {
        yield* store.apply(
          threadCreatedEvent(`create:${id}`, makeThread(id, EPOCH, { archivedAt: EPOCH })),
        );
      }
      ids.sort((a, b) => b.localeCompare(a));
      for (const [cursor, id] of ids.entries()) {
        const page = yield* mcp.listThreads(client, {
          allProjects: true,
          archived: true,
          limit: 1,
          cursor,
        });
        assert.equal(page.total, ids.length);
        assert.equal(page.nextCursor, cursor === 0 ? 1 : null);
        assert.deepStrictEqual(
          page.threads.map((thread) => [thread.threadId, thread.archivedAt]),
          [[id, DateTime.formatIso(EPOCH)]],
        );
      }
      const active = yield* mcp.listThreads(client, { allProjects: true });
      assert.isFalse(active.threads.some((thread) => ids.includes(thread.threadId)));
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("does not list the copy of a moved thread as an ordinary active thread", () => {
    const destinationThreadId = ThreadId.make("thread:import:moved");
    const threads: ReadonlyArray<OrchestrationV2ThreadShell> = [
      shell("thread:stays", "project:a", false),
      {
        ...shell("thread:moved", "project:a", false),
        handoff: {
          state: "departed",
          handoffId: "handoff:moved",
          environmentId: EnvironmentId.make("environment:destination"),
          label: "Destination",
          threadId: destinationThreadId,
        },
      },
    ];
    const moved = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: () => Effect.succeed(threads),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(
                  threads.filter((thread) => options?.threadIds?.includes(thread.id) ?? true),
                ),
              ),
            ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, { allProjects: true, settled: false });
      // Leaving the copy out and naming its destination both tell the caller where the thread is.
      const unmarked = listed.threads.filter(
        (thread) =>
          thread.threadId !== "thread:stays" &&
          !JSON.stringify(thread).includes(destinationThreadId),
      );
      assert.deepStrictEqual(
        unmarked.map((thread) => thread.threadId),
        [],
      );
      assert.isTrue(listed.threads.some((thread) => thread.threadId === "thread:stays"));
    }).pipe(Effect.provide(moved));
  });

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("names the threads a listed thread was handed off from and to", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, { projectId: ProjectId.make("project:a") });
      const links = Object.fromEntries(
        listed.threads.map((thread) => [
          thread.threadId,
          [
            thread.handedOffFrom?.threadId,
            thread.handedOffFrom?.file,
            thread.handedOffTo?.threadId,
          ],
        ]),
      );
      assert.deepStrictEqual(links["thread:a-awake"], [
        "thread:wrote-the-file",
        "/tmp/handoffs/2026-12-07-auth.md",
        "thread:continued",
      ]);
      assert.deepStrictEqual(links["thread:a-snoozed"], [undefined, undefined, undefined]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("never holds every thread's shell at once to fill a page of finished threads", () => {
    const projectId = ProjectId.make("project:many-finished");
    const threadCount = 1_200;
    const requestSizes: Array<number> = [];
    const recorded = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          readShellSnapshot: (options) => {
            requestSizes.push(options?.threadIds?.length ?? Number.POSITIVE_INFINITY);
            return real.readShellSnapshot(options);
          },
        }),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      for (let index = 0; index < threadCount; index += 1) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:many-finished-${index}`),
          threadId: ThreadId.make(`thread:many-finished-${index}`),
          projectId,
          title: `Thread ${index}`,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        statuses: ["failed", "interrupted", "cancelled"],
        limit: 12,
      });
      assert.deepStrictEqual([listed.threads, listed.total], [[], 0]);
      assert.isBelow(Math.max(0, ...requestSizes), threadCount);
    }).pipe(Effect.provide(recorded));
  });

  it.effect("a finished-only page keeps its status when a new run starts during the read", () => {
    const listed = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const service = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: (query) =>
            real
              .listProjectThreads(query)
              .pipe(
                Effect.tap(Deferred.succeed(listed, undefined)),
                Effect.tap(Deferred.await(resume)),
              ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:changing-status");
      const title = "Changing status mid-page";
      yield* store.apply(
        threadCreatedEvent("list:created", { ...makeThread(threadId, EPOCH), title }),
      );
      const start = (ordinal: number, status: "completed" | "running") =>
        store.apply(
          runEvent(
            `list:run:${ordinal}`,
            "run.created",
            makeRun({
              id: RunId.make(`run:changing-status:${ordinal}`),
              ordinal,
              status,
              threadId,
              startedAt: EPOCH,
              completedAt: status === "completed" ? EPOCH : null,
            }),
          ),
        );
      yield* start(1, "completed");
      const read = mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
        statuses: ["completed"],
        limit: 1,
      });
      const first = yield* Effect.forkChild(read);
      yield* Deferred.await(listed);
      const writer = yield* start(2, "running").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(resume, undefined);
      const page = yield* Fiber.join(first);
      yield* Fiber.join(writer);
      assert.deepStrictEqual(
        page.threads.map((thread) => thread.status),
        ["completed"],
      );
      assert.equal(page.total, 1);
      assert.equal((yield* read).total, 0);
    }).pipe(Effect.provide(service));
  });

  it.effect("keeps a page within the result budget and resumes at the thread left out", () => {
    // One page by `limit`, so only the size cap can split it.
    const threads = Array.from({ length: 100 }, (_, index) =>
      shell(`thread:paged-${index}`, "project:paged", false),
    );
    // The first thread has no shell, so the cursor runs one ahead of the rows listed.
    const withShells = threads.slice(1);
    const paged = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listActiveThreadPage: activePage(threads),
          readShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? [];
            return Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(withShells.filter((thread) => threadIds.includes(thread.id))),
              ),
            );
          },
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed: Array<ThreadId> = [];
      let pages = 0;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: OrchestratorMcpThreadListResult = yield* mcp.listThreads(client, {
          allProjects: true,
          limit: 100,
          cursor,
        });
        // Claude Code saves MCP results over ~25k tokens to a file instead of showing them.
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
        listed.push(...page.threads.map((thread) => thread.threadId));
        pages += 1;
        cursor = page.nextCursor;
      }
      assert.isAbove(pages, 1);
      assert.deepStrictEqual(
        listed,
        withShells.map((thread) => thread.id),
      );
    }).pipe(Effect.provide(paged));
  });

  it.effect(
    "keeps a page within the result budget when one row's background command is long",
    () => {
      const threads = [
        {
          ...shell("thread:long-command", "project:long", false),
          pendingBackgroundTasks: [
            { taskId: "shell-1", kind: "command" as const, description: "x".repeat(40_000) },
          ],
        },
        shell("thread:after-long-command", "project:long", false),
      ];
      const long = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            listActiveThreadPage: activePage(threads),
            readShellSnapshot: (options) => {
              const threadIds = options?.threadIds ?? [];
              return Effect.succeed(
                Effect.succeed(
                  makeShellSnapshot(threads.filter((thread) => threadIds.includes(thread.id))),
                ),
              );
            },
          }),
      });
      return Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* mcp.listThreads(client, { allProjects: true, limit: 1 });
        assert.deepStrictEqual(
          [page.threads.map((thread) => thread.threadId), page.nextCursor],
          [["thread:long-command"], 1],
        );
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
      }).pipe(Effect.provide(long));
    },
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (
    cwd: string,
    capabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities,
  ): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect(
    "t3_thread_interrupt stop reports the run it interrupted on a running turn with a queued message",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-thread-stop",
          adapters: [liveAdapter(cwd)],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:mcp-stop"),
            title: "Stop",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, 1);
          // A task the thread delegated, running when the thread is stopped.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId !== threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: runningRun.id,
            parentNodeId: runningRun.rootNodeId!,
            task: "child work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
            .childThreadId!;

          const stopper = {
            environmentId: EnvironmentId.make("environment:laptop"),
            threadId: ThreadId.make("thread:laptop-stopper"),
            title: "Laptop stopper",
          };
          const stopping = { ...client, client: { ...client.client!, senderThread: stopper } };
          const stopped = yield* service.interruptThread(stopping, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            reason: "Make room",
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
          // An agent's Stop must not read as the user's, on its thread or a task it delegated.
          const interrupts = (id: ThreadId) =>
            orchestrator
              .getThreadProjection(id)
              .pipe(
                Effect.map(({ turnItems }) =>
                  turnItems.flatMap((item) =>
                    item.type === "run_interrupt_request" ? [[item.message, item.stoppedBy]] : [],
                  ),
                ),
              );
          const expected = ["Stopped by an agent: Make room", stopper];
          assert.deepEqual(yield* interrupts(threadId), [expected]);
          assert.deepEqual(yield* interrupts(childThreadId), [expected]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  // A linked workflow keeps the run it started, so its stop names the one the restart cut off.
  it.effect("t3_thread_interrupt of a run that a restart cut off stops its continuation", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-interrupt-restarted");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-interrupt-restarted",
        adapters: [liveAdapter(cwd)],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-interrupt-restarted"),
          title: "Restarted",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const cut = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make("event:restart-cut"),
              type: "run.updated",
              threadId,
              runId: cut.id,
              occurredAt: now,
              payload: { ...cut, status: "cancelled", completedAt: now },
            },
          ],
          effects: [],
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId,
          messageId: MessageId.make("message:continue"),
          text: "Note: the RuCode server restarted.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: cut.id,
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.equal(continuation.status, "running");

        assert.deepEqual(yield* service.interruptThread(client, { threadId, runId: cut.id }), {
          threadId,
          runId: continuation.id,
          status: "interrupt_requested",
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
            item.type === "run_interrupt_request" ? [item.runId] : [],
          ),
          [continuation.id],
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("t3_thread_send refuses a different message under a clientRequestId already used", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-send-reused-key");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-send-reused-key",
        adapters: [
          liveAdapter(cwd, {
            ...CodexProviderCapabilities,
            turns: {
              ...CodexProviderCapabilities.turns,
              supportsActiveSteering: false,
              supportsSteeringByInterruptRestart: true,
            },
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-send-reused-key"),
          title: "Reused key",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        const first = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        if (first.delivery !== "queued") return assert.fail(`sent as ${first.delivery}`);
        assert.include(
          first.next ?? "",
          JSON.stringify({ action: "promote_to_steer", threadId, queuedRunId: first.runId }),
        );
        // What that call does here: a turn that could only be restarted keeps running.
        const threads = yield* ThreadManagementService.ThreadManagementService;
        assert.isFalse(
          yield* threads.steerQueuedRun({
            threadId,
            commandId: CommandId.make("promote:k1"),
            queuedRunId: RunId.make(first.runId),
          }),
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
          ["running", "queued"],
        );
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit:k1"),
          threadId,
          runId: RunId.make(first.runId!),
          text: "Message A, edited by the user",
        });

        // The same call again is a retry and returns the first result, even after an edit.
        const retried = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(retried.runId, first.runId);

        const reused = yield* service
          .sendToThread(client, {
            threadId,
            message: "Message B",
            mode: "queue",
            clientRequestId: "k1",
          })
          .pipe(Effect.result);
        const texts = (yield* orchestrator.getThreadProjection(threadId)).messages.map(
          (message) => message.text,
        );
        // Either B is refused with an error, or it is delivered; never dropped in silence.
        assert.isTrue(
          Result.isFailure(reused) || texts.includes("Message B"),
          `Message B was neither refused nor delivered: ${JSON.stringify({ reused, texts })}`,
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect(
    "task_cancel cancels a parent-queued follow-up and task_status accepts the listed id only from the owner",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.4" };
        const cwd = yield* checkpointWorkspace("task-cancel-and-list");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let onInterrupt: Effect.Effect<void> = Effect.void;
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: CodexProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => onInterrupt),
        });
        const layerTest = OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-task-cancel-and-list-",
              name: "task-cancel-and-list",
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              environmentDescriptor: defaultEnvDescriptor,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-and-list-parent");
          const otherThreadId = ThreadId.make("thread:task-cancel-and-list-other");
          const projectId = ProjectId.make("project:task-cancel-and-list");
          const watch = (predicate: (event: OrchestrationV2StoredEvent["event"]) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          for (const [threadId, title, commandId] of [
            [parentThreadId, "Parent", "create-parent"],
            [otherThreadId, "Other", "create-other"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(commandId),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });
          }
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a long task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Run sleep 150",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;

          // Parent ends its turn while delegate runs: t3_thread_list exposes an id task_status accepts.
          const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
          const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
            .providerTurns[0]!;
          const parentSettled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parentRun.id &&
              event.payload.status !== "running",
          );
          const now = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...parentTurn, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: parentTurn.providerThreadId,
                providerTurnId: parentTurn.id,
                runOrdinal: parent.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(parent.events, event),
            { discard: true },
          );
          yield* Fiber.join(parentSettled);
          yield* worker.drain();

          const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
            environmentId: defaultEnvDescriptor.environmentId,
            requestNamespace: `provider-session:${threadId}`,
            thread: {
              threadId,
              providerSessionId: `provider-session:${threadId}`,
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          });
          const owner = scopeOf(parentThreadId);
          const listed = yield* service.listThreads(owner, { allProjects: true });
          const row = (
            listed.threads.find((thread) => thread.threadId === parentThreadId)!
              .pendingBackgroundTasks ?? []
          ).find((entry) => entry.childThreadId === childThreadId);
          assert.isDefined(row);
          assert.equal(row.runId, parentRun.id);
          const listedStatus = yield* service
            .taskStatus(owner, NodeId.make(row.taskId))
            .pipe(Effect.result);
          assert.isTrue(Result.isSuccess(listedStatus));
          const wrongOwner = yield* service
            .taskStatus(scopeOf(otherThreadId), task.id)
            .pipe(Effect.flip);
          assert.equal(wrongOwner.code, "task_not_found");
          assert.include(wrongOwner.message, parentThreadId);

          // What the outside launch hint relies on: the wait says nothing of a child's question, the
          // launched thread names the child, and the child's own read shows the request.
          const outside: McpInvocationScope = {
            ...owner,
            thread: undefined,
            client: { sessionId: "outside", label: "Claude Code", access: "full-access" },
          };
          const readOutside = (threadId: ThreadId) =>
            service.readThread(outside, { threadId, limit: 1 });
          assert.equal((yield* readOutside(childThreadId)).thread.pendingRequestCount, 0);
          const childAsks = yield* watch((event) => event.type === "runtime-request.updated");
          yield* Queue.offer(child.events, {
            type: "runtime_request.updated",
            driver,
            threadId: childThreadId,
            runtimeRequest: makeRuntimeRequest({
              id: RuntimeRequestId.make("request:child-asks"),
              nodeId: child.turn.rootNodeId,
              providerTurnId: childTurn.id,
            }),
          });
          yield* Fiber.join(childAsks);
          const blocked = yield* service
            .waitForThread(outside, {
              threadId: parentThreadId,
              runId: parentRun.id,
              timeoutMs: 1,
              untilDelegatedWorkSettled: true,
            })
            .pipe(TestClock.withLive);
          assert.deepEqual(blocked, {
            threadId: parentThreadId,
            runId: parentRun.id,
            status: "completed",
            timedOut: true,
          });
          const launched = (yield* readOutside(parentThreadId)).thread;
          assert.equal(launched.pendingRequestCount, 0);
          assert.deepEqual(
            launched.pendingBackgroundTasks?.map((entry) => entry.childThreadId),
            [childThreadId],
          );
          const asking = (yield* readOutside(childThreadId)).thread;
          assert.equal(asking.pendingRequestCount, 1);
          assert.equal(asking.status, "running");

          // Queue a follow-up in the child via sendToThread, then cancel the delegated task.
          onInterrupt = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          const sent = yield* service.sendToThread(owner, {
            threadId: childThreadId,
            message: "Also check the logs",
            mode: "queue",
            clientRequestId: "queue-follow-up",
          });
          yield* worker.drain();
          assert.equal(sent.status, "queued");
          const cancelled = yield* service.cancelTask(owner, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          assert.equal(cancelled.status, "cancel_requested");
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
            "interrupted",
          );
          assert.equal(childAfter.runs.find((run) => run.id === sent.runId)?.status, "cancelled");
          assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

it.layer(
  McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-service-coordinator-",
    name: "mcp-service-coordinator",
    environmentDescriptor: defaultEnvDescriptor,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
      makeStubAdapter(ProviderInstanceId.make("codex")),
    ]),
  }),
)("OrchestratorMcpService linked coordinator sends", (it) => {
  it.effect("starts a turn for a linked coordinator's steer to an idle coordinator", () => {
    const idle = liveThreadShell(ThreadId.make("thread:idle-coordinator"));
    return Effect.gen(function* () {
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("seed:idle-coordinator"),
            type: "thread.created",
            threadId: idle.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(idle).thread,
          },
        ],
      });
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const send = mcp.sendToThread(linkedCoordinator, {
        threadId: idle.id,
        message: "Now.",
        mode: "steer",
        clientRequestId: "first",
      });

      const first = yield* send;
      assert.equal(first.delivery, "started");
      assert.deepEqual(yield* send, first);
    }).pipe(
      Effect.provide(layerOrchestratorMcp()),
      Effect.provideService(Gate.AgentMessageGate, coordinates(idle.id)),
    );
  });

  it.effect("wakes an idle coordinator for Chief's steer and no one else's", () => {
    const idle = liveThreadShell(ThreadId.make("thread:chief-target"));
    const chiefShell = liveThreadShell(ThreadId.make("thread:chief"));
    const otherShell = liveThreadShell(ThreadId.make("thread:not-chief"));
    const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
      environmentId: EnvironmentId.make("environment:thread-lookup"),
      requestNamespace: `provider-session:${threadId}`,
      thread: {
        threadId,
        providerSessionId: `provider-session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      chiefThreadId: chiefShell.id,
      issuedAt: 1,
    });
    const gate = { batch: () => Effect.succeed(null), coordinates: () => Effect.succeed(false) };
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      for (const shell of [idle, chiefShell, otherShell]) {
        const runId = RunId.make(`run:${shell.id}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`seed:${shell.id}`),
              type: "thread.created",
              threadId: shell.id,
              occurredAt: DateTime.makeUnsafe(0),
              payload: idleThreadProjection(shell).thread,
            },
            ...(shell === idle
              ? []
              : [
                  {
                    id: EventId.make(`seed:run:${shell.id}`),
                    type: "run.created" as const,
                    threadId: shell.id,
                    runId,
                    occurredAt: DateTime.makeUnsafe(0),
                    payload: makeRun({ id: runId, threadId: shell.id }),
                  },
                ]),
          ],
        });
      }
      /* oxlint-disable t3code/no-mock-soup-in-tests -- the real gate needs a whole running coordinator around it. */
      yield* Gate.layerInstall.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(CoordinatorRegistry)({ coordinatorThreadId: Effect.succeed(idle.id) }),
            Layer.mock(WakeRules)({ agentMessage: () => Effect.void }),
            Layer.mock(WakeScheduler)({ nextBatchAt: Effect.succeed("2026-12-13T11:09:00.000Z") }),
          ),
        ),
        Layer.build,
      );
      /* oxlint-enable t3code/no-mock-soup-in-tests */
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const send = (from: ThreadId, mode: "auto" | "steer") =>
        mcp.sendToThread(scopeOf(from), {
          threadId: idle.id,
          message: "Now.",
          mode,
          clientRequestId: `${mode}:${from}`,
        });

      assert.equal((yield* send(otherShell.id, "steer")).delivery, "batched");
      assert.equal((yield* send(chiefShell.id, "auto")).delivery, "batched");
      assert.equal((yield* send(chiefShell.id, "steer")).delivery, "started");
    }).pipe(
      Effect.scoped,
      Effect.provide(layerOrchestratorMcp()),
      Effect.provideService(Gate.AgentMessageGate, gate),
    );
  });
});
