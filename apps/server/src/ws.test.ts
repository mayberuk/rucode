import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- FIFOs and a client outside this process's libuv pool.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Parks libuv workers in open().
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds FIFO paths outside Effect services.
import * as NodePath from "node:path";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthAccessStreamEvent,
  AuthProvidersManageScope,
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderSessionId,
  RunId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
} from "@t3tools/contracts/environment";
import { GitManagerError } from "@t3tools/contracts/git";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  isListedThreadLineage,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import {
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
} from "@t3tools/contracts/rpc";
import {
  ServerConfigStreamEvent,
  applyServerProviderDeltas,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  serverConfigSnapshotDigest,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerSettingsUpdateResult,
  applyServerSettingsWirePatch,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Context from "effect/Context";
import * as Ws from "./ws.ts";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import {
  applyShellStreamEvents,
  mergeShellSnapshotProjects,
} from "../../../packages/client-runtime/src/state/shellReducer.ts";
import * as Statement from "effect/sql/Statement";
import { layerTestAnalytics, makeTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import { AnalyticsService } from "./telemetry/AnalyticsService.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as Keybindings from "./keybindings.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as ServerSettings from "./serverSettings.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeProviderSession,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../testkit/PersistenceFixtures.ts";
import {
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
} from "./ws.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  AccountSwitchingError,
  type AccountSwitchRecord,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { type Note, NoteError } from "@t3tools/contracts/note";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { PluginCardError } from "@t3tools/contracts/pluginCards";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import type { UsageFleetRead } from "@t3tools/contracts/usageLedger";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Logger from "effect/Logger";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Chief from "./chief/ChiefService.ts";
import { ChiefService } from "./chief/services.ts";
import { CoordinatorCalls } from "./coordinator/CoordinatorCalls.ts";
import { CoordinatorRegistry } from "./coordinator/CoordinatorRegistry.ts";
import * as CoordinatorService from "./coordinator/CoordinatorService.ts";
import { CoordinatorStore } from "./persistence/CoordinatorStore.ts";
import * as GitManager from "./git/GitManager.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import { SettlementHolds } from "./orchestration-v2/SettlementHolds.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as PluginThreadIndex from "./pluginCards/core/PluginThreadIndex.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ReadyToTry from "./questions/ReadyToTry.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ExternalSessionHolds } from "./orchestration-v2/ExternalSessionHolds.ts";
import { layerDispatchInstructions, layerQuestionHolds, layerQuestions } from "./server.ts";
import * as Result from "effect/Result";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as SameMachineDiscovery from "./peer/SameMachineDiscovery.ts";
import * as SendLater from "./sendLater/SendLaterService.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ProjectActionSuggestions from "./projectActions/ProjectActionSuggestions.ts";
import * as ThreadRecapService from "./orchestration-v2/ThreadRecapService.ts";
import * as NoteActions from "./notes/NoteActions.ts";
import * as NoteIntake from "./notes/NoteIntake.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SlackService from "./slack/SlackService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as PoolConversionRun from "./accounts/pools/poolConversionRun.ts";
import * as AccountPoolStore from "./accounts/pools/AccountPoolStore.ts";
import * as AccountRegistry from "./accounts/AccountRegistry.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as BootServiceControl from "./bootServiceControl/BootServiceControl.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as UsageFederation from "./usage/ledger/UsageFederation.ts";
import { ConfirmedLimitsSlot } from "./usage/ledger/ConfirmedLimits.ts";
import * as AccountSwitchLog from "./accounts/switching/AccountSwitchLog.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as WrappedService from "./wrapped/WrappedService.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-10-25T00:00:00.000Z",
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
    },
    versionAdvisory: {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateCommand: null,
      canUpdate: false,
      checkedAt: null,
      message: null,
    },
    workspaceSnapshots: [
      { cwd: "/repo", checkedAt: "2026-10-25T00:00:00.000Z", slashCommands: [], skills: [] },
    ],
  };

  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: { ...base.usageLimits!, checkedAt: "2026-10-25T00:05:00.000Z" },
          versionAdvisory: {
            ...base.versionAdvisory!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ],
    ),
  );
  assert.isFalse(sameProvidersIgnoringCheckedAt([base], [{ ...base, status: "warning" }]));
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          usageLimits: {
            ...base.usageLimits!,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 30 }],
          },
        },
      ],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [{ ...base, versionAdvisory: { ...base.versionAdvisory!, latestVersion: "1.1.0" } }],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          workspaceSnapshots: [
            { cwd: "/repo", checkedAt: "2026-10-25T00:05:00.000Z", slashCommands: [], skills: [] },
          ],
        },
      ],
    ),
  );
});
const TEST_DEFAULT_ISO = "2026-10-27T00:00:00.000Z";
const TEST_DEFAULT_DATE = DateTime.makeUnsafe(TEST_DEFAULT_ISO);

const makeTestThreadShell = (
  overrides: Partial<OrchestrationV2ThreadShell> & { readonly id: ThreadId },
): OrchestrationV2ThreadShell => {
  const instanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("project:test"),
    title: overrides.id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: TEST_DEFAULT_DATE,
    updatedAt: TEST_DEFAULT_DATE,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
};

const makeTestProjectShell = (
  overrides: Partial<OrchestrationProjectShell> & { readonly id: ProjectId },
): OrchestrationProjectShell => ({
  title: overrides.id,
  workspaceRoot: `/tmp/${overrides.id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TEST_DEFAULT_ISO,
  updatedAt: TEST_DEFAULT_ISO,
  ...overrides,
});

const makeEmptyThreadProjection = (
  thread: OrchestrationV2AppThread,
): OrchestrationV2ThreadProjection => ({
  thread,
  runs: [],
  attempts: [],
  nodes: [],
  messages: [],
  turnItems: [],
  visibleTurnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  plans: [],
  subagents: [],
  runtimeRequests: [],
  contextHandoffs: [],
  contextTransfers: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  updatedAt: thread.updatedAt,
});

const makeTestServerProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: TEST_DEFAULT_ISO,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeTestProviderInstance = (overrides: Partial<ProviderInstance> = {}): ProviderInstance => {
  const instanceId = overrides.instanceId ?? ProviderInstanceId.make("codex");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("codex");
  const provider = makeTestServerProvider({ instanceId, driver: driverKind });
  return {
    instanceId,
    driverKind,
    continuationIdentity: defaultProviderContinuationIdentity({ driverKind, instanceId }),
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId,
      driver: driverKind,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("openSession is not exercised by ws tests"),
    },
    textGeneration: fromRunner("ws-test", () =>
      Effect.die("textGeneration is not exercised by ws tests"),
    ),
    ...overrides,
  };
};

const pickWsRpcs = <
  const Tags extends ReadonlyArray<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES>,
>(
  tags: Tags,
) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  );

const overrideService = <Id, S extends object>(
  tag: Context.Service<Id, S>,
  overrides: Partial<S>,
) =>
  Layer.effect(
    tag,
    Effect.map(tag, (base) => tag.of({ ...base, ...overrides })),
  );

const provideServiceOverride =
  <Id, S extends object>(tag: Context.Service<Id, S>, overrides: Partial<S>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(tag, (base) =>
      Effect.provideService(effect, tag, tag.of({ ...base, ...overrides })),
    );

const makeServerConfigRpcLayer = (id: string, scopes: ReadonlyArray<AuthEnvironmentScope> = []) =>
  Ws.layerServerConfigWsRpc({
    currentSession: {
      sessionId: AuthSessionId.make(id),
      subject: id,
      method: "browser-session-cookie",
      scopes: [...scopes],
    },
    settingsClient: { secretReferences: true },
  });

const makeLayerConfigSources = () => {
  const base = ServerEnvironment.layerIdentity.pipe(
    Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-config-" })),
  );
  const platform = Layer.mergeAll(
    FeatureFlags.layer,
    ServerSelfUpdate.layerRefusedUpdates,
    McpProviderSessions.layer,
    EventLoopMonitor.layer,
    Keybindings.layer,
    EnvironmentTheme.layer,
    ProviderInstanceRegistry.layerEmpty,
    ExternalLauncher.layer,
    SessionStore.layer,
    PairingGrantStore.layer,
    Layer.succeed(
      HostResources.HostResources,
      HostResources.HostResources.of({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 1,
          availableMemoryBytes: 0,
          totalMemoryBytes: 0,
          diskFreeBytes: null,
          diskTotalBytes: null,
        }),
        pressure: Stream.never,
        readPressure: Effect.succeed(CALM_HOST_PRESSURE),
      }),
    ),
    Layer.succeed(
      UsageLimitSources.UsageLimitSources,
      UsageLimitSources.UsageLimitSources.of({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
        consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
      }),
    ),
    Layer.succeed(
      RemoteOpenTargets.RemoteOpenTargets,
      RemoteOpenTargets.RemoteOpenTargets.of({
        resolveTargets: () => Effect.succeed([]),
        resolveSettledTargets: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        subscribeChanges: Effect.succeed(Stream.empty),
        resolveAvailable: () => Effect.succeed([]),
        resolve: () => Effect.succeed([]),
      }),
    ),
  ).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(
    SecretResolver.layer,
    EnvironmentAuth.layer,
    overrideService(ExternalLauncher.ExternalLauncher, {
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveSettledAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
      resolveSettledFileManagerRevealKind: () => Effect.undefined,
    }),
    overrideService(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      namedProjectsRoot: process.cwd(),
    }),
  ).pipe(Layer.provideMerge(platform));
};

const layerConfigSources = makeLayerConfigSources();

const layerServerConfigRpcServices = (id: string, analytics = makeTestAnalytics()) =>
  Layer.mergeAll(
    Layer.succeed(AnalyticsService, analytics),
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make(id),
          label: id,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.0.0",
          capabilities: { repositoryIdentity: false, serverUpdateStaging: true },
        }),
      }),
    ),
    overrideService(EnvironmentAuth.EnvironmentAuth, {
      getDescriptor: () =>
        Effect.succeed({
          policy: "loopback-browser",
          bootstrapMethods: [],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: `${id}-session`,
        }),
    }),
  );

const ReplayTestLayer = Layer.mergeAll(
  OrchestrationEventStore.layer,
  ThreadViewers.layer,
  CommandOutputHub.layer,
).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-replay-" })));

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = makeTestProjectShell({
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      createdAt: now,
      updatedAt: now,
    });
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (input) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
            Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
            Stream.orDie,
          );
        },
      }),
      provideServiceOverride(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      }),
      provideServiceOverride(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      }),
      provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      }),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater!.sequence : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const at = DateTime.makeUnsafe(now);
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify(
          makeMessage(threadId, MessageId.make("message:streaming-replay"), at, {
            creationSource: "web",
            text,
            streaming,
          }),
        )}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ).pipe(Stream.orDie),
      }),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const archivedDate = DateTime.makeUnsafe(now);
    const shell = (id: string, archivedAt: DateTime.Utc | null = null) =>
      makeTestThreadShell({ id: ThreadId.make(id), archivedAt });
    const project = makeTestProjectShell({ id: ProjectId.make("project:group") });

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: ThreadId.make("thread:shell"),
                      cause: "batch failed",
                    }),
                  )
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", archivedDate)],
                  });
            }),
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? archivedDate : null);
            }),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        provideServiceOverride(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);

    // Past the event replay's cap, the published-event log replays one row per changed key.
    let longGapHead = 0;
    for (let version = 2; version < 1_200; version++) {
      longGapHead = yield* insert("thread", "thread:active", version);
    }
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* store.publishCommitted(
      yield* store
        .readApplicationEvents({ afterSequence: 0, throughSequence: longGapHead })
        .pipe(Stream.runCollect),
    );
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(
      longGapItems.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      ),
      [
        ["thread.removed", archived, "thread:archived"],
        ["project.updated", projectUpdated, project.id],
        ["thread.removed", missing, "thread:missing"],
        ["thread.updated", longGapHead, "thread:active"],
      ],
    );
    assert.deepEqual(longGapItems.at(-1), {
      kind: "synchronized",
      throughSequence: longGapHead,
      eventLogId: store.eventLogId,
    });
    assert.deepEqual(shellReads, [["thread:archived", "thread:missing", "thread:active"]]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "shell replay certifies highWater on synchronized so filtered gaps do not force a reload",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-27T00:00:00.000Z";
      const at = DateTime.makeUnsafe(now);
      const subagentId = ThreadId.make("thread:filtered-subagent");
      const projectId = ProjectId.make("project:filtered-replay");
      const project = makeTestProjectShell({
        id: projectId,
        title: "Filtered",
        workspaceRoot: "/tmp/filtered",
        createdAt: now,
        updatedAt: now,
      });
      let nextVersion = 0;
      const insertProject = (sequence?: number) =>
        sequence === undefined
          ? sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence))
          : sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${sequence}, ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence));
      const insertFilteredSubagentMessages = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              const [row] = yield* sql<{ sequence: number }>`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (
                  ${`filtered-replay:subagent:${version}`}, 'thread', ${subagentId}, ${version},
                  'message.updated', ${now}, 'server', ${JSON.stringify(
                    makeMessage(subagentId, MessageId.make(`message:filtered:${version}`), at, {
                      creationSource: "web",
                      text: "delta",
                      streaming: true,
                    }),
                  )}, '{}', 2
                ) RETURNING sequence
              `;
              last = row!.sequence;
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      assert.equal(baseline, 10_000);
      const afterFiltered = yield* insertFilteredSubagentMessages(900);
      assert.equal(afterFiltered, 10_900);

      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
          ...store,
          streamProjectedApplicationEvents: () => Stream.empty,
        },
      ) =>
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, eventStore),
          provideServiceOverride(ThreadManagement.ThreadManagementService, {
            listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            listActiveShellIndex: () => Effect.succeed([]),
            readShellSnapshot: () =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 2,
                  snapshotSequence: afterFiltered,
                  threads: [],
                  archivedThreads: [],
                }),
              ),
          }),
          provideServiceOverride(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          }),
          provideServiceOverride(ProjectService.ProjectService, {
            getShell: () => Effect.succeedSome(project),
          }),
          (effect) =>
            PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
              Effect.tap(PubSub.shutdown),
              Effect.flatMap((changes) =>
                effect.pipe(
                  provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                    subscribeChanges: PubSub.subscribe(changes),
                  }),
                ),
              ),
            ),
        );

      // 1. 900 filtered subagent events emit only a verified synchronized marker at 10,900.
      const firstResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(firstResume, [
        { kind: "synchronized", throughSequence: 10_900, eventLogId: store.eventLogId },
      ]);

      // Idle resume at highWater omits throughSequence.
      const idleResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(idleResume, [{ kind: "synchronized", eventLogId: store.eventLogId }]);

      // Full snapshot omits throughSequence on synchronized (snapshot already carries snapshotSequence).
      const fullSnapshot = Array.from(
        yield* runShell({
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        fullSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized", eventLogId: store.eventLogId }],
      );

      // Old client omitting requestCompletionMarker receives no synchronized marker.
      const legacyClient = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
        }),
      );
      assert.deepEqual(legacyClient, []);

      // 2. 101 more events push the gap from baseline to 1,001 (> 1,000), including one visible delta.
      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFilteredSubagentMessages(100);
      assert.equal(afterSecondGap, 11_001);

      // Resuming from the certified 10,900 delivers the visible delta strictly before synchronized(11,001).
      const secondResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        secondResume.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: 11_001, eventLogId: store.eventLogId },
        ],
      );

      // Without the advanced cursor, baseline (10,000) would now be refused with snapshot-required.
      const staleResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(staleResume, [{ kind: "snapshot-required" }]);

      // 3. A mid-replay projection failure fails the stream and never emits synchronized.
      const runFailingReplay = (afterSequence: number) =>
        Effect.gen(function* () {
          const emittedBeforeFailure: Array<unknown> = [];
          const exit = yield* subscribeOrchestrationV2Shell({
            afterSequence,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }).pipe(
            Effect.flatMap((stream) =>
              stream.pipe(
                Stream.tap((item) =>
                  Effect.sync(() => {
                    emittedBeforeFailure.push(item);
                  }),
                ),
                Stream.runDrain,
              ),
            ),
            Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
              ...store,
              streamProjectedApplicationEvents: () => Stream.empty,
            }),
            provideServiceOverride(ThreadManagement.ThreadManagementService, {
              listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            }),
            provideServiceOverride(ProjectStore.ProjectStoreV2, {
              listShells: () => Effect.succeed([]),
            }),
            provideServiceOverride(ProjectService.ProjectService, {
              getShell: () =>
                Effect.fail(
                  new ProjectService.ProjectOperationError({
                    operation: "read-project",
                    cause: "project read failed",
                  }),
                ),
            }),
            (effect) =>
              PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
                Effect.flatMap((changes) =>
                  effect.pipe(
                    provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                      subscribeChanges: PubSub.subscribe(changes),
                    }),
                  ),
                ),
              ),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(emittedBeforeFailure, []);
        });
      yield* runFailingReplay(afterFiltered);

      // 4. Changed-key replay (> 1,000 events in ShellChangeLog) certifies throughSequence on
      //    both visible+filtered and all-filtered/empty replays, and never on failed or evicted resumes.
      const publishRange = (fromExclusive: number, throughInclusive: number) =>
        store
          .readApplicationEvents({
            afterSequence: fromExclusive,
            throughSequence: throughInclusive,
          })
          .pipe(Stream.runCollect, Effect.flatMap(store.publishCommitted));
      yield* publishRange(baseline - 1, afterSecondGap);

      const changesWithVisible = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        changesWithVisible.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: afterSecondGap, eventLogId: store.eventLogId },
        ],
      );

      // Changed-key replay mid-projection failure never emits synchronized.
      yield* runFailingReplay(baseline);

      // Purely filtered > 1,000-event changed-key replay emits only synchronized(throughSequence).
      const afterLongFiltered = yield* insertFilteredSubagentMessages(1_050);
      yield* publishRange(afterSecondGap, afterLongFiltered);
      const changesAllFiltered = Array.from(
        yield* runShell({
          afterSequence: afterSecondGap,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(changesAllFiltered, [
        { kind: "synchronized", throughSequence: afterLongFiltered, eventLogId: store.eventLogId },
      ]);

      // Oversize event replay falls back to verified changed-key replay when covered, or refuses when not.
      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
        getReplayStats: () => Effect.succeed({ eventCount: 1, rawPayloadBytes: 9 * 1024 * 1024 }),
      };
      const oversizeCovered = Array.from(
        yield* runShell(
          {
            afterSequence: afterSecondGap,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeCovered, [
        { kind: "synchronized", throughSequence: afterLongFiltered, eventLogId: store.eventLogId },
      ]);

      // Evicting the cursor from ShellChangeLog (> 50 distinct keys) forces snapshot-required or an
      // authoritative snapshot without throughSequence.
      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++) {
            const evictProjectId = ProjectId.make(`project:evict:${index}`);
            const version = nextVersion++;
            const [row] = yield* sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:evict:${version}`}, 'project', ${evictProjectId}, 0,
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId: evictProjectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `;
            last = row!.sequence;
          }
          return last;
        }),
      );
      yield* publishRange(afterLongFiltered, evictedHead);
      const evictedRefused = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(evictedRefused, [{ kind: "snapshot-required" }]);
      const evictedSnapshot = Array.from(
        yield* runShell({
          afterSequence: baseline,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        evictedSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized", eventLogId: store.eventLogId }],
      );
      const oversizeEvicted = Array.from(
        yield* runShell(
          {
            afterSequence: afterLongFiltered,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeEvicted, [{ kind: "snapshot-required" }]);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live.each(["events", "changes", "live", "live-compact-deltas"] as const)(
  "a nested child that wakes after filtered events reaches its root on the client (%s)",
  (mode) =>
    Effect.gen(function* () {
      const compactDeltas = mode === "live-compact-deltas";
      const isLiveWake = mode === "live" || compactDeltas;
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-05T00:00:00.000Z";
      const at = DateTime.makeUnsafe(now);
      const versions = new Map<string, number>();
      const insert = (threadId: ThreadId, transcript = false) => {
        const version = versions.get(threadId) ?? 0;
        versions.set(threadId, version + 1);
        return sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`wake:${threadId}:${version}`}, 'thread', ${threadId}, ${version},
            ${transcript ? "message.updated" : "provider-session.detached"}, ${now}, 'server',
            ${JSON.stringify(
              transcript
                ? makeMessage(threadId, MessageId.make(`message:wake:${version}`), at, {
                    creationSource: "web",
                    text: "Working",
                    streaming: true,
                  })
                : { providerSessionId: "session:wake", detachedAt: now },
            )}, '{}', 2
          ) RETURNING sequence
        `.pipe(Effect.map(([row]) => row!.sequence));
      };
      const publish = (afterSequence: number) =>
        Effect.gen(function* () {
          yield* store.publishCommitted(
            yield* store
              .readApplicationEvents({
                afterSequence,
                throughSequence: yield* store.latestApplicationSequence,
              })
              .pipe(Stream.runCollect),
          );
        });
      const shell = (id: string, parent: string | null, title: string | null = null) =>
        makeTestThreadShell({
          id: ThreadId.make(id),
          projectId: ProjectId.make("project:wake"),
          title: title ?? id,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          pinnedAt: null,
          snoozedUntil: null,
          lineage: {
            parentThreadId: parent === null ? null : ThreadId.make(parent),
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: ThreadId.make("thread:root"),
          },
          status: "completed",
          activityRunStatus: title === null ? null : "running",
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
        });
      const root = shell("thread:root", null);
      const middle = shell("thread:middle", "thread:root");
      let child = shell("thread:child", "thread:middle");
      const rows = () => [root, middle, child];
      const work = (title: string) =>
        Effect.suspend(() => {
          child = shell("thread:child", "thread:middle", title);
          return insert(child.id);
        });

      // The client holds a trimmed snapshot: the dormant middle and child are left out.
      const cursor = yield* insert(root.id);
      const filtered = mode === "changes" ? 1_100 : 10;
      for (let index = 0; index < filtered; index++) yield* insert(child.id, true);
      let wake = isLiveWake ? 0 : yield* work("Working");
      const highWater = yield* store.latestApplicationSequence;
      // Leave the log cold in the stored-event case, as after a server restart.
      if (mode !== "events") yield* publish(0);

      let again = 0;
      const items = yield* subscribeOrchestrationV2Shell({
        afterSequence: cursor,
        requestCompletionMarker: true,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        ...(compactDeltas ? { compactShell: true, compactIds: true, acceptShellDeltas: true } : {}),
      }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.tap((item) =>
              Effect.gen(function* () {
                if (isLiveWake && item.kind === "synchronized") {
                  wake = yield* work("Working");
                  yield* publish(highWater);
                } else if (
                  again === 0 &&
                  wake > 0 &&
                  (item.kind === "snapshot" || ("sequence" in item && item.sequence >= wake))
                ) {
                  // The child works on, so the chain the client now holds is enough.
                  const before = yield* store.latestApplicationSequence;
                  again = yield* work("Still working");
                  yield* publish(before);
                }
              }),
            ),
            Stream.takeUntil((item) => "sequence" in item && item.sequence === again),
            Stream.runCollect,
          ),
        ),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([middle.id, child.id]),
          getThreadShell: (threadId) =>
            Effect.sync(() => rows().find((row) => row.id === threadId) ?? null),
          getShellSnapshot: (options) =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
              archivedThreads: [],
            })),
          listActiveShellIndex: () =>
            Effect.sync(() =>
              rows().map((row) => ({
                ...row,
                mayBeLive: row.activityRunStatus !== null,
                hasRemoteTasks: false,
              })),
            ),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.sync(() => ({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
                archivedThreads: [],
              })),
            ),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
      );

      // The client's reducer commits a cursor after each item, and the completion marker moves it
      // past the filtered events it certifies.
      let held: OrchestrationV2ShellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: cursor,
        projects: [],
        threads: [root],
        archivedThreads: [],
      };
      for (const item of items) {
        if (item.kind === "snapshot") {
          held = mergeShellSnapshotProjects(held, item.snapshot);
        } else if (item.kind === "synchronized" && item.throughSequence !== undefined) {
          held = {
            ...held,
            snapshotSequence: Math.max(held.snapshotSequence, item.throughSequence),
          };
        } else if ("sequence" in item) {
          held = applyShellStreamEvents(held, [item]);
        }
      }
      const byId = new Map(held.threads.map((thread) => [thread.id, thread] as const));
      let listed = byId.get(child.id);
      while (listed?.lineage.parentThreadId != null && !isListedThreadLineage(listed.lineage)) {
        listed = byId.get(listed.lineage.parentThreadId);
      }
      assert.equal(listed?.id, root.id);
      assert.equal(byId.get(child.id)?.title, "Still working");
      // One snapshot carries the chain; the child's next update goes out alone.
      const kinds = items.map((item) =>
        item.kind === "thread.updated"
          ? `${item.thread.id}@${item.sequence}`
          : item.kind === "thread.patched"
            ? `patch:${item.threadId}@${item.sequence}`
            : item.kind,
      );
      assert.deepEqual(
        kinds,
        compactDeltas
          ? ["synchronized", "snapshot", `patch:${child.id}@${again}`]
          : isLiveWake
            ? ["synchronized", "snapshot", `${child.id}@${again}`]
            : ["snapshot", "synchronized", `${child.id}@${again}`],
      );
      if (compactDeltas) {
        const syncItem = items[0];
        const snapItem = items[1];
        const patchItem = items[2];
        assert.deepEqual(syncItem, {
          kind: "synchronized",
          throughSequence: highWater,
          eventLogId: store.eventLogId,
        });
        assert.isTrue(
          snapItem?.kind === "snapshot" &&
            snapItem.compactShell === true &&
            snapItem.idTable === true,
        );
        assert.deepEqual(patchItem, {
          kind: "thread.patched",
          sequence: again,
          location: "active",
          threadId: child.id,
          patch: { title: "Still working" },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    let serializedEvents = 0;
    const rawLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
      {
        sequence: 1,
        commandId: null,
        event: messageUpdatedEvent(
          "event:shared-live:message",
          makeMessage(threadId, messageId, at, { text: "Done" }),
        ),
      },
      {
        sequence: 2,
        commandId: null,
        event: turnItemUpdatedEvent(
          "event:shared-live:reply",
          makeTurnItem(threadId, TurnItemId.make("item:shared-live:reply"), at, {
            type: "assistant_message",
            messageId,
            text: "Done",
            streaming: false,
          }),
        ),
      },
    ];
    for (const entry of rawLive) {
      Object.defineProperty(entry.event, "toJSON", {
        value() {
          serializedEvents += 1;
          return { ...entry.event };
        },
      });
    }
    const live = freeze(rawLive);
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        }),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.equal(serializedEvents, live.length);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("a thread subscription that reads a corrupt database reports the recovery advice", () =>
  Effect.gen(function* () {
    const cause = Object.assign(new Error("database disk image is malformed"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 11,
    });
    const error = yield* subscribeOrchestrationV2Thread({
      threadId: ThreadId.make("thread-corrupt"),
    }).pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getThreadSnapshot: (threadId) =>
          Effect.fail(
            new Orchestrator.OrchestratorProjectionError({
              threadId,
              cause: new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause) }),
            }),
          ),
      }),
      Effect.flip,
    );
    assert.include(error.message, "SQLITE_CORRUPT");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell enrichment loads only projects at refreshed workspace roots", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.make;
    const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    const at = "2026-10-27T00:00:00.000Z";
    const workspaceRoot = "/tmp/enrichment-refresh";
    const ids = Array.from({ length: 64 }, (_, index) =>
      ProjectId.make(`project:enrichment:${index}`),
    );
    for (const [index, projectId] of ids.entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: EventId.make(`event:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: projectId,
          workspaceRoot: index < 2 ? workspaceRoot : `${workspaceRoot}/${index}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }

    const rowsRead: Array<number> = [];
    const unresolved = {
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    };
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
      }),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...projects,
        listShells: (options) =>
          projects
            .listShells(options)
            .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
      }),
      provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
        getAvailable: () => Effect.succeed(unresolved),
      }),
    );
    const [refresh] = yield* stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? PubSub.publish(changes, {
              workspaceRoot,
              repositoryIdentityResolved: true,
              enrichment: { ...unresolved, repositoryIdentityResolved: true },
            }).pipe(Effect.andThen(TestClock.adjust("25 millis")))
          : Effect.void,
      ),
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.isDefined(refresh);
    assert.deepEqual(
      refresh.snapshot.projects.map((project) => project.id),
      ids.slice(0, 2),
    );
    assert.deepEqual(refresh.resolvedRepositoryIdentityRoots, [workspaceRoot]);
    assert.deepEqual(rowsRead, [64, 2], "startup and refresh project rows read");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const serveWebSocketRoute = (subject: string) =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(
      overrideService(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("compression-test"),
            subject,
            method: "bearer-access-token",
            scopes: [],
          }),
      }),
      overrideService(SessionStore.SessionStore, {
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
      layerTestAnalytics,
    ).pipe(Layer.provide(Layer.fresh(layerConfigSources)));
    const route = Ws.makeWsRoute(() => RpcServer.make(RpcGroup.make(), WS_RPC_SERVER_OPTIONS));
    const context = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provide(services),
      ),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    return `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
  });

it.live.each([
  { subject: "desktop-bootstrap", extensions: "" },
  { subject: "one-time-token", extensions: "permessage-deflate" },
])("negotiates compression for $subject sessions", ({ subject, extensions }) =>
  Effect.gen(function* () {
    const url = yield* serveWebSocketRoute(subject);
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket(url, { origin: "t3code://app" })),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        }),
    );
    assert.equal(socket.extensions, extensions);
  }).pipe(Effect.scoped),
);

// Pings over one plain and one compressed socket each time it reads a line.
const PING_CLIENT = `
import { WebSocket } from "@effect/platform-node/NodeWS";
const open = (perMessageDeflate) => new Promise((resolve, reject) => {
  const socket = new WebSocket(process.argv[1], { perMessageDeflate });
  socket.once("open", () => resolve(socket));
  socket.once("error", reject);
});
Promise.all([open(false), open(true)]).then((sockets) => {
  const ping = () => sockets.forEach((socket) => {
    socket.once("message", () => console.log(socket.extensions || "plain"));
    socket.send('{"_tag":"Ping"}');
  });
  process.stdin.on("data", ping);
  ping();
});
`;

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "answers pings on compressed sockets while file reads block every libuv worker",
  () =>
    Effect.gen(function* () {
      const url = yield* serveWebSocketRoute("one-time-token");
      const client = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn(
            process.execPath,
            ["--input-type=module", "-e", PING_CLIENT, url],
            {
              cwd: import.meta.dirname,
              stdio: ["pipe", "pipe", "inherit"],
            },
          ),
        ),
        (child) => Effect.sync(() => child.kill()),
      );
      const pongs = yield* Queue.unbounded<string>();
      client.stdout.on("data", (chunk) =>
        Queue.offerAllUnsafe(pongs, String(chunk).trim().split("\n")),
      );
      const takePongs = Queue.takeN(pongs, 2).pipe(Effect.map((names) => names.toSorted()));
      assert.deepEqual(yield* takePongs, ["permessage-deflate", "plain"]);

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ws-wedge-"));
          const fifos = Array.from({ length: 4 }, (_, index) => NodePath.join(dir, `${index}`));
          NodeChildProcess.execFileSync("mkfifo", fifos);
          for (const fifo of fifos) NodeFS.open(fifo, "r", () => {});
          return { dir, fifos };
        }),
        ({ dir, fifos }) =>
          Effect.sync(() => {
            // Opening read-write never blocks on Linux and releases the parked reader.
            for (const fifo of fifos) NodeFS.closeSync(NodeFS.openSync(fifo, "r+"));
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
      );
      client.stdin.write("\n");
      const blocked = yield* takePongs.pipe(Effect.timeoutOption("2 seconds"));
      assert.deepEqual(Option.getOrUndefined(blocked), ["permessage-deflate", "plain"]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "cached",
  "omit-keybindings",
  "expired-editors",
  "expired-targets",
  "direct-pending",
  "direct-cached",
  "direct-settled",
  "direct-reversed-completion",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const omitKeybindings = discovery === "omit-keybindings";
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const fresherBound = [
        ...bound,
        { kind: "lan" as const, httpBaseUrl: "http://192.168.1.20:3773/" },
      ];
      const tailnet = { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" };
      const endpoints = [...bound, tailnet];
      const mergedEndpoints = [...fresherBound, tailnet];
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const availableStarted = yield* Deferred.make<void>();
      const finishAvailable = yield* Deferred.make<void>();
      let resolveAvailableCalls = 0;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("config-test"),
        overrideService(ExternalLauncher.ExternalLauncher, {
          // An expired cache answers stale at once; only the settled read sees its refresh.
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "expired-editors" ? Effect.void : Deferred.await(finishDiscovery),
              ),
              Effect.as(discovery === "expired-editors" ? [] : (["file-manager"] as const)),
            ),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.succeed(
          RemoteOpenTargets.RemoteOpenTargets,
          RemoteOpenTargets.RemoteOpenTargets.of({
            resolveTargets: () =>
              Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
                Effect.andThen(
                  discovery === "cached" || direct || discovery === "expired-targets"
                    ? Effect.void
                    : Deferred.await(finishRemoteDiscovery),
                ),
                Effect.as(discovery === "expired-targets" ? [] : targets),
              ),
            resolveSettledTargets: () =>
              (discovery === "cached" || direct
                ? Effect.void
                : Deferred.await(finishRemoteDiscovery)
              ).pipe(Effect.as(targets)),
          }),
        ),
        Layer.succeed(
          DirectEndpoints.DirectEndpoints,
          DirectEndpoints.DirectEndpoints.of({
            subscribeChanges: Effect.succeed(Stream.empty),
            resolveAvailable: () =>
              Effect.suspend(() => {
                resolveAvailableCalls += 1;
                return discovery === "direct-reversed-completion"
                  ? Deferred.succeed(availableStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishAvailable)),
                      Effect.as(bound),
                    )
                  : Effect.succeed(discovery === "direct-cached" ? endpoints : bound);
              }),
            resolve: () =>
              direct
                ? Deferred.succeed(directStarted, undefined).pipe(
                    Effect.andThen(
                      discovery === "direct-cached" || discovery === "direct-settled"
                        ? Effect.void
                        : discovery === "direct-reversed-completion"
                          ? Deferred.await(availableStarted)
                          : Deferred.await(finishDirect),
                    ),
                    Effect.andThen(
                      discovery === "direct-failed"
                        ? Effect.die("probe failed")
                        : Effect.succeed(
                            discovery === "direct-reversed-completion"
                              ? mergedEndpoints
                              : endpoints,
                          ),
                    ),
                    Effect.tap(() =>
                      discovery === "direct-reversed-completion"
                        ? Deferred.succeed(finishAvailable, undefined)
                        : Effect.void,
                    ),
                    Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                  )
                : Effect.succeed(bound),
          }),
        ),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("config-test").pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: omitKeybindings ? { omitKeybindings: true } : {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.deepEqual(snapshot.config.availableEditors, []);
      assert.deepEqual(
        snapshot.config.remoteOpenTargets,
        discovery === "cached" || direct ? targets : [],
      );
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-reversed-completion"
          ? mergedEndpoints
          : discovery === "direct-cached" || discovery === "direct-settled"
            ? endpoints
            : bound,
      );
      if (discovery === "direct-settled") {
        assert.equal(resolveAvailableCalls, 0);
      }
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);
      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = omitKeybindings
        ? []
        : [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < expectedUpdateCount; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending" || discovery === "expired-targets") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = yield* Queue.take(responses);
      assert.equal(resolvedEditors.type, "snapshot");
      if (resolvedEditors.type !== "snapshot") return yield* Effect.die("Missing editors");
      assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
      assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(
        resolvedEditors.config.keybindings,
        omitKeybindings ? [] : latestKeybindings.keybindings,
      );
      yield* acknowledge;
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect(
  "subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events and delivers late scratch-root recovery",
  () =>
    Effect.gen(function* () {
      const finishEditors = yield* Deferred.make<void>();
      const finishRemote = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const finishScratch = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const endpoints = [
        ...bound,
        { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
      ];
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const off = { configuredTier: "off", effectiveTier: "off" } as const;
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("config-delta-test", {
          ...makeTestAnalytics(),
          statusChanges: Stream.make(off),
        }),
        overrideService(ExternalLauncher.ExternalLauncher, {
          resolveAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.succeed(
          RemoteOpenTargets.RemoteOpenTargets,
          RemoteOpenTargets.RemoteOpenTargets.of({
            resolveTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
            resolveSettledTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
          }),
        ),
        Layer.succeed(
          DirectEndpoints.DirectEndpoints,
          DirectEndpoints.DirectEndpoints.of({
            subscribeChanges: Effect.succeed(Stream.empty),
            resolveAvailable: () => Effect.succeed(bound),
            resolve: () => Deferred.await(finishDirect).pipe(Effect.as(endpoints)),
          }),
        ),
        overrideService(ManagedProjectFolders.ManagedProjectFolders, {
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Deferred.await(finishScratch).pipe(
            Effect.as(Option.some("/t3/scratch")),
          ),
          namedProjectsRoot: process.cwd(),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("config-delta-test").pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config-delta");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { discoveryDeltas: true },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.isUndefined(snapshot.config.scratchWorkspaceRoot);
      assert.deepEqual(snapshot.config.host, { login: null });
      const snapshotBytes = JSON.stringify(snapshot).length;
      yield* acknowledge;

      const change = yield* Queue.take(responses);
      if (change.type !== "settingsUpdated") return yield* Effect.die("Expected a settings update");
      assert.deepEqual(change.payload.telemetry, off);
      yield* acknowledge;

      yield* Deferred.succeed(finishRemote, undefined);
      const remoteEvent = yield* Queue.take(responses);
      assert.deepEqual(remoteEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { remoteOpenTargets: targets },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishDirect, undefined);
      const directEvent = yield* Queue.take(responses);
      assert.deepEqual(directEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { directEndpoints: endpoints },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishEditors, undefined);
      const editorsEvent = yield* Queue.take(responses);
      assert.deepEqual(editorsEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: {
          availableEditors: ["file-manager"],
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: "file-explorer",
        },
      });
      yield* acknowledge;

      const deltaBytes = JSON.stringify([remoteEvent, directEvent, editorsEvent]).length;
      assert.isBelow(deltaBytes, snapshotBytes * 0.25);

      yield* Deferred.succeed(finishScratch, undefined);
      const recovered = yield* Queue.take(responses);
      if (recovered.type !== "snapshot") return yield* Effect.die("Expected a config snapshot");
      assert.equal(recovered.config.scratchWorkspaceRoot, "/t3/scratch");
      assert.deepEqual(recovered.config.observability.telemetry, off);
      assert.isFalse(recovered.config.observability.relayTracingAllowed);
      yield* acknowledge;

      const refusedUpdates = [{ targetVersion: "1.1.0", reason: "old launcher" }];
      yield* SubscriptionRef.set(yield* ServerSelfUpdate.RefusedUpdates, refusedUpdates);
      assert.deepEqual(yield* Queue.take(responses), {
        version: 1,
        type: "discoveryUpdated",
        payload: { refusedUpdates },
      });
      yield* acknowledge;

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(
      Effect.provideService(HostProcess.Username, null),
      Effect.provide(Layer.fresh(layerConfigSources)),
    ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(Ws.AuthAccessWsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        Ws.layerAuthAccessWsRpc(AuthSessionId.make("current")).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.merge(
            RpcInstrumentation.makeRpcInstrumentationLayer({
              userAgent: undefined,
              surface: undefined,
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              overrideService(EnvironmentAuth.EnvironmentAuth, {
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              overrideService(PairingGrantStore.PairingGrantStore, {
                streamChanges: subscribe(pairingChanges),
              }),
              overrideService(SessionStore.SessionStore, {
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider = makeTestServerProvider({
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    });
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const makeOnDemandInstance = () =>
      makeTestProviderInstance({
        instanceId,
        driverKind: ProviderDriverKind.make("claudeAgent"),
        ...(scansCwd
          ? { snapshotForCwd: () => Effect.die("snapshotForCwd is not called in this test") }
          : {}),
      });
    const configRpcServices = Layer.mergeAll(
      layerServerConfigRpcServices("config-test"),
      overrideService(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      overrideService(ProjectService.ProjectService, {
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      overrideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        listInstances: Effect.sync(() => [makeOnDemandInstance()]),
        getInstance: () => Effect.sync(() => makeOnDemandInstance()),
      }),
      Layer.succeed(
        UsageLimitSources.UsageLimitSources,
        UsageLimitSources.UsageLimitSources.of({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
          refresh: Effect.void,
          consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
        }),
      ),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        makeServerConfigRpcLayer("config-test").pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: [
        ...Array.from({ length: 250 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(400),
        })),
        { name: "compact", description: "Compact the conversation" },
      ],
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[{ name: "compact" }], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A probe that only restamps checkedAt sends nothing: the next push is the 00:10 one below.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A backward checkedAt change is emitted immediately instead of being suppressed.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const backward = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (backward.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.equal(backward.payload.providers[0]?.checkedAt, "2026-10-25T00:09:00.000Z");
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });

    // A client that never reads keybindings and takes capability profiles gets neither the
    // keybindings nor the repeated option descriptors; an older client's snapshot is unchanged.
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [{ id: "low", label: "Low" }],
    };
    const withModels: ServerProvider = {
      ...provider,
      models: ["a", "b", "c"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: { optionDescriptors: [effort] },
      })),
    };
    registryProviders = [withModels];
    const snapshotWith = (id: string, payload: object) =>
      Effect.gen(function* () {
        const requestId = RpcMessage.RequestId(id);
        yield* server.write(0, {
          _tag: "Request",
          id: requestId,
          tag: WS_METHODS.subscribeServerConfig,
          payload,
          headers: Headers.empty,
        });
        const event = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        if (event.type !== "snapshot" && event.type !== "compactSnapshot") {
          return yield* Effect.die("Missing snapshot");
        }
        yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
        return event;
      });
    const legacy = yield* snapshotWith("legacy-config", { workspaceSnapshotsOnDemand: true });
    const slim = yield* snapshotWith("slim-config", {
      workspaceSnapshotsOnDemand: true,
      omitKeybindings: true,
      modelCapabilityProfiles: true,
    });
    assert.equal(legacy.type, "snapshot");
    assert.isAbove(legacy.config.keybindings.length, 0);
    assert.deepEqual(
      legacy.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionDescriptors: [effort] })),
    );
    if (slim.type !== "compactSnapshot") return yield* Effect.die("Expected a compact snapshot");
    assert.deepEqual([slim.config.keybindings, slim.config.issues], [[], []]);
    assert.deepEqual(slim.config.modelCapabilityProfiles, { p0: [effort] });
    assert.deepEqual(
      slim.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionProfileId: "p0" })),
    );
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect(
  "subscribeServerConfig with checkStampDeltas emits compact checkStampsUpdated deltas without resending catalogs",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const hubId = UsageLimitSourceId.make("hub");
      const initialProvider = makeTestServerProvider({
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        checkedAt: "2026-10-25T00:00:00.000Z",
        models: Array.from({ length: 40 }, (_, index) => ({
          slug: `model-${index}`,
          name: `Model ${index}`,
          isCustom: false,
          capabilities: null,
        })),
        slashCommands: Array.from({ length: 80 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(200),
        })),
        skills: Array.from({ length: 60 }, (_, index) => ({
          name: `skill-${index}`,
          description: "s".repeat(200),
          path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
          enabled: true,
        })),
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
        },
        versionAdvisory: {
          status: "current",
          currentVersion: "1.0.0",
          latestVersion: "1.0.0",
          updateCommand: null,
          canUpdate: false,
          checkedAt: "2026-10-25T00:00:00.000Z",
          message: null,
        },
      });
      const initialSource: UsageLimitSourceSnapshot = {
        id: hubId,
        kind: "cliproxy",
        label: "Team Hub",
        origin: "http://hub.test:8317",
        endpoint: "http://hub.test:8317",
        checkedAt: "2026-10-25T00:00:00.000Z",
        accounts: [
          {
            id: "acc-1",
            driver: ProviderDriverKind.make("codex"),
            email: "first@example.com",
            plan: "Pro",
            models: Array.from({ length: 50 }, (_, index) => `gpt-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("claudeAgent"),
            email: "second@example.com",
            plan: "Max",
            models: Array.from({ length: 50 }, (_, index) => `claude-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      };

      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const providerPulled = yield* Queue.unbounded<void>();
      const sourceChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("check-stamp-delta-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([initialProvider]),
          streamChanges: Stream.fromQueue(providerChanges).pipe(
            Stream.tap(() => Queue.offer(providerPulled, undefined)),
          ),
        }),
        overrideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          listInstances: Effect.succeed([
            makeTestProviderInstance({
              instanceId,
              driverKind: ProviderDriverKind.make("claudeAgent"),
              snapshotForCwd: () => Effect.die("snapshotForCwd is not called in this test"),
            }),
          ]),
        }),
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed([initialSource]),
            streamChanges: Stream.unwrap(
              Effect.map(PubSub.subscribe(sourceChanges), (subscription) =>
                Stream.concat(Stream.make([initialSource]), Stream.fromSubscription(subscription)),
              ),
            ),
            refresh: Effect.void,
            consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
          }),
        ),
      );

      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("check-stamp-delta-test").pipe(Layer.provide(configRpcServices)),
        ),
      );

      const requestId = RpcMessage.RequestId("check-stamps");
      const ack = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
          usageLimitSources: true,
          discoveryDeltas: true,
          checkStampDeltas: true,
        },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      yield* ack;
      const initialSourcesEvent = yield* Queue.take(responses);
      assert.equal(initialSourcesEvent.type, "usageLimitSourcesUpdated");
      const fullSourceEventBytes = JSON.stringify(initialSourcesEvent).length;
      yield* ack;

      // 1. Provider health tick with only checkedAt changes sends a tiny checkStampsUpdated delta.
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: {
            ...initialProvider.usageLimits!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const providerStampEvent = yield* Queue.take(responses);
      assert.deepEqual(providerStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          providers: [
            {
              instanceId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(providerStampEvent).length, 256);
      yield* ack;

      // 2. Hub poll where acc-1 succeeded and acc-2 kept its last good reading sends only acc-1's stamp.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:05:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                ...initialSource.accounts[0]!.usageLimits,
                checkedAt: "2026-10-25T00:05:00.000Z",
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const sourceStampEvent = yield* Queue.take(responses);
      assert.deepEqual(sourceStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          usageLimitSources: [
            {
              id: hubId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(sourceStampEvent).length, fullSourceEventBytes * 0.2);
      yield* ack;

      // 3. A real quota change still delivers providerStatusDeltas (still omitting unchanged catalogs).
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:10:00.000Z",
          usageLimits: {
            checkedAt: "2026-10-25T00:10:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const realProviderDelta = yield* Queue.take(responses);
      assert.equal(realProviderDelta.type, "providerStatusDeltas");
      if (realProviderDelta.type === "providerStatusDeltas") {
        assert.equal(realProviderDelta.payload.providers[0]?.models, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.slashCommands, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.skills, undefined);
        assert.equal(
          realProviderDelta.payload.providers[0]?.usageLimits?.windows[0]?.usedPercent,
          25,
        );
      }
      yield* ack;

      // 4. A real hub balance change still delivers usageLimitSourcesUpdated.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:10:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                checkedAt: "2026-10-25T00:10:00.000Z",
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 48 }],
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const realSourceUpdate = yield* Queue.take(responses);
      assert.equal(realSourceUpdate.type, "usageLimitSourcesUpdated");

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exit = yield* Ws.runGitStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        gitWorkflow: { runStackedAction: () => Effect.fail(failure) },
        refreshStatus: (cwd) =>
          Ws.refreshGitStatus(
            {
              refreshStatus: (refreshCwd) =>
                Deferred.succeed(refreshed, refreshCwd).pipe(
                  Effect.andThen(Effect.fail(refreshFailure)),
                ),
            },
            cwd,
          ),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.void,
      },
    ).pipe(Stream.runDrain, Effect.exit);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }),
);

it.effect("stopping a Git stream interrupts the push and refreshes after cleanup", () =>
  Effect.gen(function* () {
    const pushing = yield* Deferred.make<void>();
    const events: string[] = [];
    const push = Deferred.succeed(pushing, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
    );
    const fiber = yield* Ws.runGitStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        gitWorkflow: { runStackedAction: () => push },
        refreshStatus: (cwd) => Effect.sync(() => void events.push(cwd)),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.sync(() => void events.push("success")),
      },
    ).pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(pushing);
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(events, ["interrupted", "/repo"]);
  }),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(
      2,
      "thread.deleted",
      makeThread(threadId, DateTime.makeUnsafe(now), {
        projectId: ProjectId.make("project:deleted-resume"),
        title: "Deleted",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
        runtimeMode: "approval-required",
        deletedAt: DateTime.makeUnsafe(now),
      }),
    );

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      }),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const stored = (
      sequence: number,
      event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        ...event,
      } as OrchestrationV2DomainEvent,
    });
    const makeReply = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
      makeMessage(threadId, messageId, now, { text, streaming, updatedAt });
    const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
      makeTurnItem(threadId, itemId, updatedAt, {
        type: "assistant_message",
        status: streaming ? "running" : "completed",
        startedAt: now,
        messageId,
        text,
        streaming,
      });
    const makeToolItem = (id: string, ordinal: number) =>
      makeTurnItem(threadId, TurnItemId.make(id), now, {
        type: "command_execution",
        ordinal,
        title: "Check",
        input: "pwd",
        exitCode: 0,
      });
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      stored(1, {
        type: "message.updated",
        occurredAt: now,
        payload: makeReply("Hel", true, now),
      }),
      stored(2, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeReplyItem("Hel", true, now),
      }),
      // Non-coalescible completed tool flushes each streaming pair immediately without timers.
      stored(3, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeToolItem("item:tool-1", 2),
      }),
      stored(4, {
        type: "message.updated",
        occurredAt: later,
        payload: makeReply("Hello", true, later),
      }),
      stored(5, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello", true, later),
      }),
      stored(6, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeToolItem("item:tool-2", 3),
      }),
      stored(7, {
        type: "message.updated",
        occurredAt: later,
        payload: makeReply("Hello!", false, later),
      }),
      stored(8, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello!", false, later),
      }),
    ];
    const collect = (acceptTextDeltas: boolean) =>
      subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        acceptDedupedBodies: true,
        ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(liveEvents),
        }),
      );

    const legacyItems = yield* collect(false);
    const deltaItems = yield* collect(true);

    assert.deepEqual(
      legacyItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      liveEvents.map((event) => ["event" as const, event.sequence]),
    );
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[3], {
      kind: "text-delta",
      sequence: 5,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
    });
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "settled reasoning keeps its final chunk as a delta before compaction, live and on replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      // Longer than the compaction threshold, so the settled body would become a preview.
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
        makeTurnItem(threadId, itemId, updatedAt, {
          type: "reasoning",
          status: streaming ? "running" : "completed",
          startedAt: now,
          text,
          streaming,
        });
      const events = [
        { occurredAt: now, payload: reasoning(streamedText, true, now) },
        { occurredAt: later, payload: reasoning(`${streamedText}Final tail.`, false, later) },
      ];
      const subscribe = (live: ReadonlyArray<OrchestrationV2StoredEvent>) =>
        subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          provideServiceOverride(ThreadManagement.ThreadManagementService, {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(live),
          }),
        );
      const finalDelta = (sequence: number) => ({
        kind: "text-delta" as const,
        sequence,
        target: "turn-item" as const,
        id: itemId,
        offset: streamedText.length,
        chunk: "Final tail.",
        occurredAt: later,
        done: true as const,
      });

      const liveItems = yield* subscribe(
        events.map((event, index) => ({
          sequence: index + 1,
          commandId: null,
          event: {
            id: EventId.make(`reasoning-delta:${index}`),
            threadId,
            type: "turn-item.updated" as const,
            ...event,
          },
        })),
      );
      assert.deepEqual(liveItems.at(-1), finalDelta(2));

      let lastSequence = 0;
      for (const [version, event] of events.entries()) {
        const [row] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`reasoning-replay:${version}`}, 'thread', ${threadId}, ${version}, 'turn-item.updated',
          ${DateTime.formatIso(event.occurredAt)}, 'server',
          ${JSON.stringify(event.payload)}, '{}', 2
        ) RETURNING sequence
      `;
        lastSequence = row!.sequence;
      }
      const replayItems = yield* subscribe([]);
      assert.deepEqual(replayItems.at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const t0 = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const t2 = DateTime.makeUnsafe("2026-10-13T00:00:02.000Z");
      const t3 = DateTime.makeUnsafe("2026-10-13T00:00:03.000Z");
      const t4 = DateTime.makeUnsafe("2026-10-13T00:00:04.000Z");
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      const makeReply = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
        makeMessage(threadId, messageId, t0, { text, streaming, updatedAt });
      const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) =>
        makeTurnItem(threadId, itemId, updatedAt, {
          type: "assistant_message",
          status: streaming ? "running" : "completed",
          startedAt: t0,
          messageId,
          text,
          streaming,
        });
      const makeToolItem = (id: string, ordinal: number, updatedAt: DateTime.Utc) =>
        makeTurnItem(threadId, TurnItemId.make(id), updatedAt, {
          type: "command_execution",
          ordinal,
          title: `Check ${ordinal}`,
          input: "pwd",
          exitCode: 0,
        });

      let streamVersion = 0;
      const persistEvent = (
        event:
          | {
              readonly type: "message.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReply>;
            }
          | {
              readonly type: "turn-item.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReplyItem> | ReturnType<typeof makeToolItem>;
            },
      ) =>
        Effect.gen(function* () {
          const version = streamVersion++;
          const eventId = EventId.make(`resume-delta:${version}`);
          const [row] = yield* sql<{ sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${eventId}, 'thread', ${threadId}, ${version}, ${event.type},
              ${DateTime.formatIso(event.occurredAt)}, 'server',
              ${JSON.stringify(event.payload)}, '{}', 2
            ) RETURNING sequence
          `;
          return row!.sequence;
        });

      // Pre-drop turn: seq 1-3 already persisted, seq 4-5 arrive live as a fused text-delta before drop.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t0,
        payload: makeReply("Hel", true, t0),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeReplyItem("Hel", true, t0),
      });
      const initialHighWater = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeToolItem("item:resume-tool-1", 2, t0),
      });
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: messageUpdatedEvent("resume-delta:3", makeReply("Hello", true, t1)),
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: turnItemUpdatedEvent("resume-delta:4", makeReplyItem("Hello", true, t1)),
        },
      ];

      const provideLiveTailService = (
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence?: (afterSequence: number | undefined) => void,
      ) =>
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: (input) => {
            onAfterSequence?.(input?.afterSequence);
            const afterSequence = input?.afterSequence ?? 0;
            return Stream.fromIterable(events.filter((event) => event.sequence > afterSequence));
          },
        });

      let preDropTailAfterSequence: number | undefined;
      const preDropItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(preDropLive, (afterSequence) => {
          preDropTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(preDropTailAfterSequence, initialHighWater);

      // Persist the two pre-drop live events plus missed mid-turn events recorded while disconnected.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t1,
        payload: makeReply("Hello", true, t1),
      });
      const dropSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t1,
        payload: makeReplyItem("Hello", true, t1),
      });
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t2,
        payload: makeReply("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeReplyItem("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeToolItem("item:resume-tool-2", 3, t2),
      });
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t3,
        payload: makeReply("Hello, world", true, t3),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeReplyItem("Hello, world", true, t3),
      });
      const replayEndSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeToolItem("item:resume-tool-3", 4, t3),
      });

      // Live tail events arriving after resume completes the turn.
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: messageUpdatedEvent(
            "resume-delta:live-msg",
            makeReply("Hello, world!", false, t4),
          ),
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: turnItemUpdatedEvent(
            "resume-delta:live-item",
            makeReplyItem("Hello, world!", false, t4),
          ),
        },
      ];

      let resumedTailAfterSequence: number | undefined;
      const resumedItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: dropSequence,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          resumedTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(resumedTailAfterSequence, replayEndSequence);

      // Unbroken legacy non-delta stream over the exact same sequence of events.
      let legacyTailAfterSequence: number | undefined;
      const legacyItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          legacyTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(legacyTailAfterSequence, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const initialProjection = makeEmptyThreadProjection(
        makeThread(threadId, t0, { projectId, title: "Resume delta test" }),
      );
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: initialProjection,
      });

      const afterDrop = wireRoundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const preDropSyncIndex = preDropItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(preDropSyncIndex, 0);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(
        preDropItems
          .slice(preDropSyncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.sequence === dropSequence),
      );

      const afterResume = wireRoundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = wireRoundTrip(legacyItems).reduce(applyThreadStreamItem, seed);

      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      const syncIndex = resumedItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(syncIndex, 0);
      assert.isTrue(resumedItems.slice(0, syncIndex).some((item) => item.kind === "text-delta"));
      assert.isTrue(
        resumedItems
          .slice(syncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.target === "message" && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: first!.sequence,
                requestCompletionMarker: true,
              });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = makeTestProjectShell({
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        createdAt: now,
        updatedAt: now,
      });
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        }).pipe(
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
            ...events,
            readApplicationEvents: () => Stream.die("A cursor at the head has no events to replay"),
          }),
        );
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                  getAvailable: () =>
                    Effect.succeed({
                      repositoryIdentity: identity,
                      faviconPath: null,
                      repositoryIdentityResolved: true,
                    }),
                }),
              ),
            ),
          ),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const decodeWireThreadFamily = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadFamily),
);

const seedOmittableShellThread = Effect.fn("test.seedOmittableShellThread")(function* (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const parentThreadId = input.parentThreadId ?? null;
  const baseThread = makeThread(input.id, now, {
    projectId: input.projectId,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    worktreePath: input.worktreePath ?? null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(`${input.id}:created`, baseThread),
  ];
  if (input.archived === true) {
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  }
  if (input.deleted === true) {
    events.push({
      id: EventId.make(`${input.id}:deleted`),
      type: "thread.deleted",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, deletedAt: now },
    });
  }
  yield* sink.write({ events });
});

// Serves getThreadFamily through RpcServer JSON wire serialization against real SQLite stores.
const makeOmittableShellWireCaller = Effect.fn("test.makeOmittableShellWireCaller")(function* () {
  const scopes = [AuthOrchestrationReadScope];
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(Ws.OrchestrationReadWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      Layer.mergeAll(
        Ws.layerOrchestrationReadWsRpc,
        RpcAuthorization.layer(scopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callOmittableShellWire")(function* (
    tag: typeof ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    payload: unknown,
  ) {
    const id = String(nextRequestId++);
    yield* write(0, { _tag: "Request", id, tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    assert.strictEqual(response._tag, "Exit");
    if (response._tag !== "Exit") throw new Error(`Unexpected RPC response: ${response._tag}`);
    assert.strictEqual(response.exit._tag, "Success");
    if (response.exit._tag !== "Success") {
      throw new Error(`RPC ${tag} failed: ${JSON.stringify(response.exit)}`);
    }
    return response.exit.value;
  });
});

it.effect(
  "getThreadFamily with compactShell and compactIds encodes active family threads compactly and excludes archived ones",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:family-compact");
      const instanceId = ProviderInstanceId.make("codex-family-instance");
      const rootId = ThreadId.make("thread:family-root");
      const activeChildId = ThreadId.make("thread:family-active-child");
      const archivedChildId = ThreadId.make("thread:family-archived-child");
      const unrelatedId = ThreadId.make("thread:unrelated-root");

      yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
      yield* seedOmittableShellThread({
        id: activeChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
      });
      yield* seedOmittableShellThread({
        id: archivedChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
        archived: true,
      });
      yield* seedOmittableShellThread({ id: unrelatedId, projectId, instanceId });

      const call = yield* makeOmittableShellWireCaller();
      const plainWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: rootId,
      })) as Record<string, unknown>;
      const compactWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: activeChildId,
        compactShell: true,
        compactIds: true,
      })) as Record<string, unknown>;

      assert.isUndefined(plainWire.compactShell);
      assert.isUndefined(plainWire.ids);
      assert.strictEqual(compactWire.compactShell, true);
      assert.isTrue(Array.isArray(compactWire.ids));
      const ids = compactWire.ids as ReadonlyArray<string>;
      assert.isTrue(ids.includes(projectId));
      assert.isTrue(ids.includes(rootId));
      assert.isTrue(ids.includes(instanceId));
      assert.isTrue(ids.includes("gpt-5.4"));
      const compactRows = compactWire.threads as ReadonlyArray<Record<string, unknown>>;
      assert.strictEqual(compactRows.length, 2);
      for (const row of compactRows) {
        assert.isFalse("runtimeMode" in row);
        assert.isFalse("interactionMode" in row);
        assert.isFalse("providerInstanceId" in row);
        assert.isFalse("archivedAt" in row);
        assert.strictEqual(typeof row.projectId, "number");
      }
      assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);

      const plainDecoded = yield* decodeWireThreadFamily(plainWire);
      const compactDecoded = yield* decodeWireThreadFamily(compactWire);
      assert.deepEqual(compactDecoded, plainDecoded);
      assert.deepEqual(
        compactDecoded.threads.map((thread) => thread.id).toSorted(),
        [activeChildId, rootId].toSorted(),
      );
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);

const serverConfigEventJsonCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigEventJson = Schema.encodeSync(serverConfigEventJsonCodec);
const decodeServerConfigEventJson = Schema.decodeUnknownSync(serverConfigEventJsonCodec);
const serverSettingsUpdateResultJsonCodec = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResultJson = Schema.encodeSync(serverSettingsUpdateResultJsonCodec);
const decodeServerSettingsUpdateResultJson = Schema.decodeUnknownSync(
  serverSettingsUpdateResultJsonCodec,
);

const compactConfigRpcs = pickWsRpcs([
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
]);
type CompactConfigRpcError = Rpc.ErrorExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;
type CompactConfigRpcSuccess = Rpc.SuccessExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;

const takeSettingsUpdateReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value === undefined || "keybindings" in value
        ? Effect.die("Expected serverUpdateSettings reply")
        : Effect.succeed(value),
    ),
  );

const takeKeybindingReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value !== undefined && "keybindings" in value
        ? Effect.succeed(value)
        : Effect.die("Expected keybinding mutation reply"),
    ),
  );

const makeCompactConfigResponseHandler =
  (
    streamQueues: ReadonlyMap<
      RpcMessage.RequestId,
      Queue.Queue<ServerConfigStreamEvent, CompactConfigRpcError>
    >,
    unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
  ) =>
  (
    response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
  ): Effect.Effect<void> => {
    if (response._tag === "Chunk") {
      const target = streamQueues.get(response.requestId);
      return target
        ? Effect.forEach(
            response.values,
            (event) => Queue.offer(target, event as ServerConfigStreamEvent),
            { discard: true },
          )
        : Effect.void;
    }
    if (response._tag === "Exit") {
      const streamTarget = streamQueues.get(response.requestId);
      if (streamTarget) {
        return response.exit._tag === "Failure"
          ? Queue.failCause(streamTarget, response.exit.cause).pipe(Effect.asVoid)
          : Queue.failCause(
              streamTarget,
              Cause.die(`Subscription ${String(response.requestId)} ended unexpectedly`),
            ).pipe(Effect.asVoid);
      }
      return response.exit._tag === "Success"
        ? Queue.offer(unaryReplies, [String(response.requestId), response.exit.value]).pipe(
            Effect.asVoid,
          )
        : Queue.failCause(unaryReplies, response.exit.cause).pipe(Effect.asVoid);
    }
    if (response._tag === "Defect") {
      const cause = Cause.die(response.defect);
      return Effect.forEach(streamQueues.values(), (queue) => Queue.failCause(queue, cause), {
        discard: true,
      }).pipe(Effect.andThen(Queue.failCause(unaryReplies, cause)), Effect.asVoid);
    }
    return Effect.void;
  };

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit RX bytes while keeping exact parity with legacy clients",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const claudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          description: "Controls reasoning depth and response latency.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "fastMode",
          label: "Fast mode",
          type: "boolean",
          currentValue: false,
          description: "Use lower-latency routing when available.",
        },
        {
          id: "contextWindow",
          label: "Context window",
          type: "select",
          currentValue: "200k",
          options: [
            { id: "200k", label: "200K", isDefault: true },
            { id: "1m", label: "1M" },
          ],
        },
      ];
      const codexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          currentValue: "medium",
          description: "Controls Codex reasoning token budget.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
        {
          id: "serviceTier",
          label: "Service tier",
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ];
      const antigravityOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "thought_level",
          label: "Thinking level",
          type: "select",
          currentValue: "medium",
          description: "Controls thinking budget for Antigravity models.",
          options: [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ];

      const makeProvider = (
        instanceId: string,
        driver: string,
        count: number,
        optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
        checkedAt = "2026-11-01T00:00:00.000Z",
      ) =>
        makeTestServerProvider({
          instanceId: ProviderInstanceId.make(instanceId),
          driver: ProviderDriverKind.make(driver),
          checkedAt,
          models: Array.from({ length: count }, (_, index) => ({
            slug: `${driver}-model-${index}`,
            name: `${driver} Model ${index}`,
            isCustom: false,
            capabilities: { optionDescriptors },
          })),
        });

      const initialProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 10, claudeOptions),
        makeProvider("codex", "codex", 8, codexOptions),
        makeProvider("antigravity", "antigravity", 8, antigravityOptions),
      ];
      let currentProviders = initialProviders;
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const providerSubscribed = yield* Queue.unbounded<void>();
      const providerPulled = yield* Queue.unbounded<void>();
      const legacyEvents = yield* Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const compactEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const legacyRequestId = RpcMessage.RequestId("legacy-config");
      const compactRequestId = RpcMessage.RequestId("compact-config");
      const streamQueues = new Map([
        [legacyRequestId, legacyEvents],
        [compactRequestId, compactEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("compact-config-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(() => currentProviders),
          streamChanges: Stream.unwrap(
            PubSub.subscribe(providerChanges).pipe(
              Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
              Effect.map((subscription) =>
                Stream.fromSubscription(subscription).pipe(
                  Stream.tap(() => Queue.offer(providerPulled, undefined)),
                ),
              ),
            ),
          ),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("compact-test", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: legacyRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: compactRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          providerStatusDeltas: true,
        },
        headers: Headers.empty,
      });

      const legacyBootstrap = yield* Queue.take(legacyEvents);
      const compactBootstrap = yield* Queue.take(compactEvents);
      assert.equal(legacyBootstrap.type, "snapshot");
      assert.equal(compactBootstrap.type, "compactSnapshot");
      if (legacyBootstrap.type !== "snapshot" || compactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Missing initial bootstrap snapshots");
      }
      assert.deepEqual(legacyBootstrap.config.host, { login: "work" });
      assert.deepEqual(compactBootstrap.config.host, { login: "work" });

      const legacyBootstrapWire = JSON.stringify(encodeServerConfigEventJson(legacyBootstrap));
      const compactBootstrapWire = JSON.stringify(encodeServerConfigEventJson(compactBootstrap));
      const decodedCompactBootstrap = decodeServerConfigEventJson(JSON.parse(compactBootstrapWire));
      assert.equal(decodedCompactBootstrap.type, "compactSnapshot");
      if (decodedCompactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected compactSnapshot after wire round-trip");
      }
      assert.deepEqual(decodedCompactBootstrap.config.keybindings, []);
      assert.deepEqual(decodedCompactBootstrap.config.host, { login: "work" });
      assert.equal(decodedCompactBootstrap.config.keybindingsOverridesOnly, true);
      assert.equal(
        Object.keys(decodedCompactBootstrap.config.modelCapabilityProfiles ?? {}).length,
        3,
      );
      assert.isDefined(decodedCompactBootstrap.config.sparseSettings);
      assert.equal(decodedCompactBootstrap.config.sparseSettings?.idleCompaction, "onReturn");
      assert.isAtMost(Object.keys(decodedCompactBootstrap.config.sparseSettings ?? {}).length, 3);

      const expandedBootstrap = {
        ...expandCompactServerConfig(decodedCompactBootstrap.config),
        keybindings: mergeWithDefaultKeybindings(decodedCompactBootstrap.config.keybindings),
      };
      const { serverTime: _expandedServerTime, ...expandedWithoutTime } = expandedBootstrap;
      const { serverTime: _legacyServerTime, ...legacyWithoutTime } = legacyBootstrap.config;
      assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
      assert.isAtMost(
        Buffer.byteLength(compactBootstrapWire),
        Buffer.byteLength(legacyBootstrapWire) * 0.3,
      );

      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-legacy"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true } },
        headers: Headers.empty,
      });
      const legacyReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent = yield* Queue.take(legacyEvents);
      const compactSettingsEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-compact"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const compactReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent2 = yield* Queue.take(legacyEvents);
      const compactSettingsEvent2 = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacySettingsEvent.type, "settingsUpdated");
      assert.equal(compactSettingsEvent.type, "settingsPatched");
      assert.equal(legacySettingsEvent2.type, "settingsUpdated");
      assert.equal(compactSettingsEvent2.type, "settingsPatched");
      if (
        legacySettingsEvent.type !== "settingsUpdated" ||
        compactSettingsEvent.type !== "settingsPatched" ||
        legacySettingsEvent2.type !== "settingsUpdated" ||
        compactSettingsEvent2.type !== "settingsPatched"
      ) {
        return yield* Effect.die("Expected settings update events");
      }

      const afterFirstPatch = applyServerSettingsWirePatch(
        expandedBootstrap.settings,
        compactSettingsEvent.payload,
      );
      assert.deepEqual(afterFirstPatch, legacySettingsEvent.payload.settings);
      const afterSecondPatch = applyServerSettingsWirePatch(
        afterFirstPatch,
        compactSettingsEvent2.payload,
      );
      assert.deepEqual(afterSecondPatch, legacySettingsEvent2.payload.settings);

      const legacyFirstReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacyReplyValue),
      );
      assert.isUndefined((JSON.parse(legacyFirstReplyWire) as Record<string, unknown>)._tag);
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(legacyFirstReplyWire)),
        legacySettingsEvent.payload.settings,
      );

      // Encode an unmarked full reply for the same second edit so the size ratio isolates compaction.
      const legacyReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacySettingsEvent2.payload.settings),
      );
      assert.isUndefined((JSON.parse(legacyReplyWire) as Record<string, unknown>)._tag);
      const compactReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(compactReplyValue),
      );
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
        legacySettingsEvent2.payload.settings,
      );

      const legacyEditRxBytes =
        Buffer.byteLength(legacyReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent2)));
      const compactEditRxBytes =
        Buffer.byteLength(compactReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent2)));
      assert.isAtMost(compactEditRxBytes, legacyEditRxBytes * 0.25);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-kb"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+d",
          command: "diff.toggle",
          when: "false",
          replace: { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
          overridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const upsertReply = yield* takeKeybindingReply(unaryReplies);
      const legacyKbEvent = yield* Queue.take(legacyEvents);
      const compactKbEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacyKbEvent.type, "keybindingsUpdated");
      assert.equal(compactKbEvent.type, "keybindingsUpdated");
      if (
        legacyKbEvent.type !== "keybindingsUpdated" ||
        compactKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected keybindingsUpdated");
      }
      assert.equal(compactKbEvent.payload.keybindings.length, 1);
      assert.equal(compactKbEvent.payload.overridesOnly, true);
      assert.deepEqual(upsertReply.keybindings, compactKbEvent.payload.keybindings);
      assert.equal(upsertReply.overridesOnly, true);
      assert.equal(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.deepEqual(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).filter(
          (rule) => rule.command === "diff.toggle",
        ),
        legacyKbEvent.payload.keybindings.filter((rule) => rule.command === "diff.toggle"),
      );

      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      const updatedProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 11, claudeOptions, "2026-11-01T00:05:00.000Z"),
        initialProviders[1]!,
        initialProviders[2]!,
      ];
      currentProviders = updatedProviders;
      yield* PubSub.publish(providerChanges, updatedProviders);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");

      const legacyProviderEvent = yield* Queue.take(legacyEvents);
      const compactProviderEvent = yield* Queue.take(compactEvents);
      assert.equal(legacyProviderEvent.type, "providerStatuses");
      assert.equal(compactProviderEvent.type, "providerStatusDeltas");
      if (
        legacyProviderEvent.type !== "providerStatuses" ||
        compactProviderEvent.type !== "providerStatusDeltas"
      ) {
        return yield* Effect.die("Expected provider status events");
      }
      assert.isDefined(compactProviderEvent.payload.modelCapabilityProfiles);
      const expandedDeltaProviders = applyServerProviderDeltas(
        expandedBootstrap.providers,
        expandProviderModelCapabilities(
          compactProviderEvent.payload.providers,
          compactProviderEvent.payload.modelCapabilityProfiles,
        ),
      );
      assert.deepEqual(expandedDeltaProviders, legacyProviderEvent.payload.providers);

      yield* server.write(0, { _tag: "Interrupt", requestId: legacyRequestId, interruptors: [] });
      yield* server.write(0, { _tag: "Interrupt", requestId: compactRequestId, interruptors: [] });
    }).pipe(
      Effect.provideService(HostProcess.Username, "work"),
      Effect.provide(Layer.fresh(layerConfigSources)),
      Effect.scoped,
    ),
);

it.effect(
  "falls back to full settings and keybindings when defaults digests are missing or mismatched",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const sharedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ];
      const providers = [
        makeTestServerProvider({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          checkedAt: "2026-11-01T00:00:00.000Z",
          models: [
            {
              slug: "claude-a",
              name: "Claude A",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
            {
              slug: "claude-b",
              name: "Claude B",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
          ],
        }),
      ];

      const missingEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const mismatchedEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const missingRequestId = RpcMessage.RequestId("missing-digest-config");
      const mismatchedRequestId = RpcMessage.RequestId("mismatched-digest-config");
      const streamQueues = new Map([
        [missingRequestId, missingEvents],
        [mismatchedRequestId, mismatchedEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("digest-mismatch-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(providers),
          streamChanges: Stream.never,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("digest-mismatch", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: missingRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          sparseSettings: true,
        },
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: mismatchedRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });

      const missingBootstrap = yield* Queue.take(missingEvents);
      const mismatchedBootstrap = yield* Queue.take(mismatchedEvents);
      assert.equal(missingBootstrap.type, "snapshot");
      assert.equal(mismatchedBootstrap.type, "compactSnapshot");
      if (missingBootstrap.type !== "snapshot" || mismatchedBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected fallback bootstrap events");
      }
      assert.deepEqual(missingBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.isUndefined(mismatchedBootstrap.config.keybindingsOverridesOnly);
      assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
      assert.deepEqual(mismatchedBootstrap.config.settings, missingBootstrap.config.settings);
      assert.isDefined(mismatchedBootstrap.config.modelCapabilityProfiles);

      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-missing-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true }, sparseResult: true },
        headers: Headers.empty,
      });
      const missingUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-mismatched-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });
      const mismatchedUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent2 = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent2 = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingSettingsEvent.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent.type, "settingsUpdated");
      assert.equal(missingSettingsEvent2.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent2.type, "settingsUpdated");

      const missingReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(missingUpdateReply)),
      ) as Record<string, unknown>;
      const mismatchedReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(mismatchedUpdateReply)),
      ) as Record<string, unknown>;
      assert.isUndefined(missingReplyWire._tag);
      assert.isUndefined(mismatchedReplyWire._tag);
      assert.equal(missingReplyWire.defaultAutoPull, true);
      assert.equal(mismatchedReplyWire.enableProviderUpdateChecks, false);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-mismatched-digest"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+alt+y",
          command: "terminal.toggle",
          replace: { key: "mod+j", command: "terminal.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
        },
        headers: Headers.empty,
      });
      const upsertResult = yield* takeKeybindingReply(unaryReplies);
      const missingKbEvent = yield* Queue.take(missingEvents);
      const mismatchedKbEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingKbEvent.type, "keybindingsUpdated");
      assert.equal(mismatchedKbEvent.type, "keybindingsUpdated");
      if (
        missingKbEvent.type !== "keybindingsUpdated" ||
        mismatchedKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected full keybindingsUpdated events");
      }
      assert.isUndefined(missingKbEvent.payload.overridesOnly);
      assert.isUndefined(mismatchedKbEvent.payload.overridesOnly);
      assert.equal(missingKbEvent.payload.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);
      assert.equal(
        mismatchedKbEvent.payload.keybindings.length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.isUndefined(upsertResult.overridesOnly);
      assert.equal(upsertResult.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);

      yield* server.write(0, { _tag: "Interrupt", requestId: missingRequestId, interruptors: [] });
      yield* server.write(0, {
        _tag: "Interrupt",
        requestId: mismatchedRequestId,
        interruptors: [],
      });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

it.effect(
  "subscribeServerConfig replies with snapshotUnchanged when knownConfigDigest matches, continues streaming settingsPatched, and resends full snapshot when settings change",
  () =>
    Effect.gen(function* () {
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("known-config-digest-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
      );
      const coldId = RpcMessage.RequestId("config-cold");
      const unchangedId = RpcMessage.RequestId("config-unchanged");
      const changedId = RpcMessage.RequestId("config-changed");
      const makeEvents = () => Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const [coldEvents, unchangedEvents, changedEvents] = yield* Effect.all([
        makeEvents(),
        makeEvents(),
        makeEvents(),
      ]);
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const streamQueues = new Map([
        [coldId, coldEvents],
        [unchangedId, unchangedEvents],
        [changedId, changedEvents],
      ]);
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("known-config-digest", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );
      const compactOptions = {
        keybindingsOverridesOnly: true,
        keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        modelCapabilityProfiles: true,
        sparseSettings: true,
        settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        providerStatusDeltas: true,
        checkStampDeltas: true,
        discoveryDeltas: true,
      };
      const subscribe = (id: RpcMessage.RequestId, knownConfigDigest?: string) =>
        server.write(0, {
          _tag: "Request",
          id,
          tag: WS_METHODS.subscribeServerConfig,
          payload: knownConfigDigest ? { ...compactOptions, knownConfigDigest } : compactOptions,
          headers: Headers.empty,
        });

      yield* subscribe(coldId);
      const coldBootstrap = yield* Queue.take(coldEvents);
      assert.equal(coldBootstrap.type, "compactSnapshot");
      if (coldBootstrap.type !== "compactSnapshot") return;
      const heldConfig = {
        ...expandCompactServerConfig(coldBootstrap.config),
        keybindings: mergeWithDefaultKeybindings(coldBootstrap.config.keybindings),
      };
      yield* server.write(0, { _tag: "Interrupt", requestId: coldId, interruptors: [] });

      const digest = serverConfigSnapshotDigest(heldConfig);
      yield* subscribe(unchangedId, digest);
      const unchangedBootstrap = yield* Queue.take(unchangedEvents);
      assert.equal(unchangedBootstrap.type, "snapshotUnchanged");
      if (unchangedBootstrap.type !== "snapshotUnchanged") return;
      yield* server.write(0, { _tag: "Ack", requestId: unchangedId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-after-unchanged"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { defaultAutoPull: true },
          sparseResult: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      yield* takeSettingsUpdateReply(unaryReplies);
      const liveSettingsEvent = yield* Queue.take(unchangedEvents);
      assert.equal(liveSettingsEvent.type, "settingsPatched");
      if (liveSettingsEvent.type === "settingsPatched") {
        assert.isTrue(
          applyServerSettingsWirePatch(heldConfig.settings, liveSettingsEvent.payload)
            .defaultAutoPull,
        );
      }
      yield* server.write(0, { _tag: "Interrupt", requestId: unchangedId, interruptors: [] });

      yield* subscribe(changedId, digest);
      const changedBootstrap = yield* Queue.take(changedEvents);
      assert.equal(changedBootstrap.type, "compactSnapshot");
      if (changedBootstrap.type !== "compactSnapshot") return;
      assert.isTrue(expandCompactServerConfig(changedBootstrap.config).settings.defaultAutoPull);
      yield* server.write(0, { _tag: "Interrupt", requestId: changedId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

const targetedProjectionRpcs = pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.getThreadProjection]);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and keeps full legacy reads working",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const threadId = ThreadId.make("thread-targeted-projection");
      const projectId = ProjectId.make("project-targeted-projection");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const thread = makeThread(threadId, now, {
        projectId,
        title: "Targeted",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
      });
      const session = makeProviderSession(ProviderSessionId.make("session-targeted"), now, {
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
      });
      const subagentA: OrchestrationV2Subagent = {
        id: NodeId.make("subagent-a"),
        threadId,
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "First",
        title: null,
        model: null,
        result: null,
        status: "running",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const subagentB: OrchestrationV2Subagent = {
        ...subagentA,
        id: NodeId.make("subagent-b"),
        prompt: "Second",
      };
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("scope-root"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/workspace/targeted",
        createdAt: now,
      };
      const checkpoint: OrchestrationV2Checkpoint = {
        id: CheckpointId.make("checkpoint-1"),
        threadId,
        scopeId: scope.id,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/t3/1"),
        status: "ready",
        files: [{ path: "src/index.ts", kind: "modified", additions: 10, deletions: 2 }],
        capturedAt: now,
      };
      const messageId = MessageId.make("msg-1");
      const userTurnItem = makeTurnItem(threadId, TurnItemId.make("item-msg-1"), now, {
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId,
        inputIntent: "turn_start",
        text: "Heavy history message",
        attachments: [],
      });
      const checkpointTurnItem = makeTurnItem(threadId, TurnItemId.make("item-checkpoint-1"), now, {
        type: "checkpoint",
        nodeId: NodeId.make("node-root"),
        ordinal: 2,
        checkpointId: checkpoint.id,
        scopeId: scope.id,
        files: checkpoint.files,
      });
      const fullProjection: OrchestrationV2ThreadProjection = {
        ...makeEmptyThreadProjection(thread),
        subagents: [subagentA, subagentB],
        providerSessions: [session],
        messages: [
          makeMessage(threadId, messageId, now, { role: "user", text: "Heavy history message" }),
        ],
        turnItems: [userTurnItem, checkpointTurnItem],
        checkpointScopes: [scope],
        checkpoints: [checkpoint],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: userTurnItem.id,
            item: userTurnItem,
          },
          {
            position: 1,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: checkpointTurnItem.id,
            item: checkpointTurnItem,
          },
        ],
      };
      const recordCalls: Array<{
        readonly fields: ReadonlyArray<string>;
        readonly filter: unknown;
      }> = [];
      let snapshotWindowCalls = 0;
      const deletedThreadId = ThreadId.make("thread-targeted-deleted");

      const services = overrideService(ThreadManagement.ThreadManagementService, {
        getThreadRecords: (requestedThreadId, fields, filter) =>
          Effect.sync(() => {
            recordCalls.push({ fields, filter });
            return requestedThreadId === deletedThreadId
              ? {
                  ...fullProjection,
                  thread: { ...thread, id: deletedThreadId, deletedAt: now },
                }
              : fullProjection;
          }),
        getThreadSnapshotWindow: () =>
          Effect.sync(() => {
            snapshotWindowCalls += 1;
            return {
              schemaVersion: 1,
              snapshotSequence: 1,
              projection: fullProjection,
              historyCursor: null,
              hasMoreHistory: false,
              latestLocalTurnOrdinal: null,
            };
          }),
      });
      const client = yield* RpcTest.makeClient(targetedProjectionRpcs).pipe(
        Effect.provide(
          Ws.layerOrchestrationReadWsRpc.pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        ),
      );

      const sessionsOnly = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["providerSessions"],
      });
      assert.deepEqual(
        sessionsOnly.providerSessions.map((entry) => entry.id),
        [session.id],
      );
      assert.deepEqual(sessionsOnly.messages, []);
      assert.deepEqual(sessionsOnly.checkpoints, []);

      const singleSubagent = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["subagents"],
        subagentId: subagentB.id,
      });
      assert.deepEqual(
        singleSubagent.subagents.map((entry) => entry.id),
        [subagentB.id],
      );
      assert.deepEqual(singleSubagent.providerSessions, []);

      const expectedFilesTotal = { count: 1, additions: 10, deletions: 2 };
      const checkpointsLight = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["checkpoints", "checkpointScopes"],
        omitCheckpointFiles: true,
      });
      assert.deepEqual(
        checkpointsLight.checkpoints.map((entry) => [entry.id, entry.files, entry.filesTotal]),
        [[checkpoint.id, [], expectedFilesTotal]],
      );
      assert.deepEqual(
        checkpointsLight.checkpointScopes.map((entry) => entry.id),
        [scope.id],
      );
      assert.equal(snapshotWindowCalls, 0);
      assert.deepEqual(recordCalls, [
        { fields: ["providerSessions"], filter: undefined },
        { fields: ["subagents"], filter: { subagentIds: [subagentB.id] } },
        { fields: ["checkpoints", "checkpointScopes"], filter: undefined },
      ]);

      const deletedError = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: deletedThreadId,
        fields: [],
      }).pipe(Effect.flip);
      assert.strictEqual(deletedError._tag, "OrchestrationV2GetThreadProjectionError");

      const transcriptSlice = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["runs", "providerThreads", "turnItems"],
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 1);
      assert.deepEqual(transcriptSlice.messages, []);
      assert.deepEqual(transcriptSlice.checkpoints, []);
      assert.deepEqual(transcriptSlice.providerSessions, []);
      const slicedCheckpointItem = transcriptSlice.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      assert.deepEqual(slicedCheckpointItem?.files, []);
      assert.deepEqual(slicedCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(slicedCheckpointItem?.filesOmitted, true);

      const legacyFull = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
      });
      assert.equal(snapshotWindowCalls, 2);
      assert.equal(legacyFull.messages.length, 1);
      const legacyFullCheckpointItem = legacyFull.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const legacyFullVisibleCheckpointItem = legacyFull.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyFull.checkpoints[0]?.files.length,
          legacyFullCheckpointItem?.files.length,
          legacyFullVisibleCheckpointItem?.type === "checkpoint"
            ? legacyFullVisibleCheckpointItem.files.length
            : -1,
        ],
        [1, 1, 1],
      );

      const legacyWithoutCheckpointFiles = yield* client[
        ORCHESTRATION_V2_WS_METHODS.getThreadProjection
      ]({
        threadId,
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 3);
      assert.equal(legacyWithoutCheckpointFiles.messages.length, 1);
      const omittedTurnCheckpointItem = legacyWithoutCheckpointFiles.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const omittedVisibleCheckpointItem = legacyWithoutCheckpointFiles.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyWithoutCheckpointFiles.checkpoints[0]?.files.length,
          omittedTurnCheckpointItem?.files.length,
          omittedVisibleCheckpointItem?.type === "checkpoint"
            ? omittedVisibleCheckpointItem.files.length
            : -1,
        ],
        [0, 0, 0],
      );
      assert.deepEqual(legacyWithoutCheckpointFiles.checkpoints[0]?.filesTotal, expectedFilesTotal);
      assert.deepEqual(omittedTurnCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(omittedTurnCheckpointItem?.filesOmitted, true);
      assert.strictEqual(omittedVisibleCheckpointItem?.type, "checkpoint");
      if (omittedVisibleCheckpointItem?.type === "checkpoint") {
        assert.deepEqual(omittedVisibleCheckpointItem.filesTotal, expectedFilesTotal);
        assert.strictEqual(omittedVisibleCheckpointItem.filesOmitted, true);
      }
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);

/* oxlint-disable t3code/no-mock-soup-in-tests -- the full RPC layer needs every server service; these stand in for the ones no case here may call. */
const layerUnusedRpcServices = Layer.mergeAll(
  AssetSigner.layer,
  WorkspacePreviewRevisions.layer,
  FetchHttpClient.layer,
  Layer.mock(HomeWidgets.HomeWidgetService)({}),
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.succeed(AnalyticsService, makeTestAnalytics()),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  OrchestrationEventStore.layer,
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(SameMachineDiscovery.SameMachineDiscovery)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(ProjectActionSuggestions.ProjectActionSuggestions)({}),
  Layer.mock(ThreadRecapService.ThreadRecapService)({}),
  Layer.mock(NoteIntake.NoteIntake)({}),
  Layer.mock(NoteActions.NoteActions)({}),
  Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(SlackService.SlackService)({}),
  Layer.mock(SendLater.SendLaterService)({ holdStopped: () => Effect.void }),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(AccountRegistry.AccountRegistry)({}),
  Layer.mock(AccountPoolStore.AccountPoolStore)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(Workflows.Workflows)({}),
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(BootServiceControl.BootServiceControl)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(UsageFederation.UsageFederation)({}),
  Layer.mock(WrappedService.WrappedService)({}),
  Layer.mock(AccountSwitchLog.AccountSwitchLog)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);
/* oxlint-enable t3code/no-mock-soup-in-tests */

const layerAllRpcServices = layerUnusedRpcServices.pipe(Layer.provideMerge(layerConfigSources));

const initiativeBoardTags = [
  WS_METHODS.pluginCardsSubscribeInitiative,
  WS_METHODS.serverProbe,
] as const;

it.effect(
  "an initiative board subscription fails as unavailable without the board layer and other methods keep serving",
  () =>
    Effect.gen(function* () {
      const rpcs = pickWsRpcs(initiativeBoardTags);
      const client = yield* RpcTest.makeClient(rpcs).pipe(
        Effect.provide(
          Ws.layerWsRpc(
            {
              sessionId: AuthSessionId.make("initiative-test"),
              subject: "initiative-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope]))),
        ),
      );

      const failure = yield* client[WS_METHODS.pluginCardsSubscribeInitiative]({
        slug: "acme-app",
      }).pipe(Stream.runCollect, Effect.flip);
      assert.instanceOf(failure, PluginCardError);
      assert.equal(failure.reason, "unavailable");
      assert.deepEqual(yield* client[WS_METHODS.serverProbe]({}), {
        serverTime: "1970-01-01T00:00:00.000Z",
      });
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const noteRpcs = pickWsRpcs([WS_METHODS.notesList, WS_METHODS.notesAdd, WS_METHODS.notesSetStatus]);

it.effect(
  "listing notes asks for a write-up of each note that is not Closed if the caller may write, and a note added over the socket is the user's",
  () =>
    Effect.gen(function* () {
      const row = (key: string, status: "open" | "picked-up" | "closed", filling: boolean) => ({
        key,
        title: key,
        status,
        someday: false,
        filling,
        repository: null,
        source: null,
        comesBack: null,
        blocks: null,
        built: null,
        checking: false,
        brokeAgain: false,
        heldTwice: false,
        created: "2026-08-01T00:00:00.000Z",
        closedAt: null,
      });
      const listed = {
        rows: [
          row("waiting", "open", false),
          row("filling", "open", true),
          row("picked", "picked-up", false),
          row("done", "closed", false),
          row("written", "open", false),
        ],
        nextCursor: null,
        pickedUp: [],
      };
      const asked: string[] = [];
      const added: unknown[] = [];
      const noteServices = Layer.merge(
        Layer.succeed(NoteIntake.NoteIntake, {
          requestFill: (key: string) =>
            Effect.sync(() => {
              asked.push(key);
              return key === "waiting";
            }),
          add: (input: unknown) =>
            Effect.suspend(() => {
              added.push(input);
              return Effect.fail(new NoteError({ reason: "failed", detail: "stop here" }));
            }),
        } as unknown as NoteIntake.NoteIntake["Service"]),
        Layer.succeed(NoteActions.NoteActions, {
          list: () => Effect.succeed(listed),
        } as unknown as NoteActions.NoteActions["Service"]),
      );
      const connect = Effect.fnUntraced(function* (
        ...scopes: ReadonlyArray<
          typeof AuthOrchestrationReadScope | typeof AuthSourceControlWriteScope
        >
      ) {
        return yield* RpcTest.makeClient(noteRpcs).pipe(
          Effect.provide(
            Ws.layerWsRpc(
              {
                sessionId: AuthSessionId.make("notes-test"),
                subject: "notes-test",
                method: "browser-session-cookie",
                scopes,
              },
              {},
              yield* ServerBrowser.ServerBrowser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.merge(RpcAuthorization.layer(scopes)), Layer.provide(noteServices)),
          ),
        );
      });

      const reader = yield* connect(AuthOrchestrationReadScope);
      assert.deepEqual(
        yield* reader[WS_METHODS.notesList]({ tab: "open", today: "2026-08-01" }),
        listed,
      );
      assert.deepEqual(asked, []);

      const client = yield* connect(AuthOrchestrationReadScope, AuthSourceControlWriteScope);
      // The queued note is reported as being filled, so the page keeps refreshing.
      assert.deepEqual(yield* client[WS_METHODS.notesList]({ tab: "open", today: "2026-08-01" }), {
        ...listed,
        rows: [{ ...listed.rows[0]!, filling: true }, ...listed.rows.slice(1)],
      });
      assert.deepEqual(asked, ["waiting", "picked", "written"]);
      yield* client[WS_METHODS.notesAdd]({ said: "a", flag: true }).pipe(Effect.flip);
      assert.deepEqual(added, [{ said: "a", flag: true, by: "user", trusted: true }]);
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.effect("attaching an older app's note to a chat cannot mark it picked up", () =>
  Effect.gen(function* () {
    const stored = { key: "note-1", status: "open" } as unknown as Note;
    const set: unknown[] = [];
    const noteServices = Layer.merge(
      Layer.succeed(NoteIntake.NoteIntake, {} as unknown as NoteIntake.NoteIntake["Service"]),
      Layer.succeed(NoteActions.NoteActions, {
        get: () => Effect.succeed(stored),
        setStatus: (input: unknown) =>
          Effect.sync(() => {
            set.push(input);
            return stored;
          }),
      } as unknown as NoteActions.NoteActions["Service"]),
    );
    const scopes = [AuthOrchestrationReadScope, AuthSourceControlWriteScope] as const;
    const client = yield* RpcTest.makeClient(noteRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("notes-test"),
            subject: "notes-test",
            method: "browser-session-cookie",
            scopes,
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.merge(RpcAuthorization.layer(scopes)), Layer.provide(noteServices)),
      ),
    );

    const picked = yield* client[WS_METHODS.notesSetStatus]({
      key: "note-1",
      status: "picked-up",
      threadId: ThreadId.make("chat"),
    });
    assert.equal(picked.status, "open");
    assert.deepEqual(set, []);
    yield* client[WS_METHODS.notesSetStatus]({ key: "note-1", status: "closed" });
    assert.deepEqual(set, [{ key: "note-1", status: "closed", trusted: true }]);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const usageReadRpcs = pickWsRpcs([WS_METHODS.usageRead]);
const usageFleetRead: UsageFleetRead = {
  asOf: DateTime.makeUnsafe("2026-12-22T10:00:00.000Z"),
  partial: true,
  machines: [
    {
      environmentId: EnvironmentId.make("devbox-biruk"),
      label: "devbox · biruk",
      state: "answered",
      lastSeenAt: DateTime.makeUnsafe("2026-12-22T10:00:00.000Z"),
    },
    {
      environmentId: EnvironmentId.make("macbook"),
      label: "MacBook",
      state: "offline",
      lastSeenAt: DateTime.makeUnsafe("2026-12-21T18:00:00.000Z"),
    },
  ],
  answers: [
    {
      environmentId: EnvironmentId.make("devbox-biruk"),
      asOf: DateTime.makeUnsafe("2026-12-22T10:00:00.000Z"),
      status: {
        state: "ready",
        reason: null,
        lastIngestAt: DateTime.makeUnsafe("2026-12-22T09:59:40.000Z"),
        otelReceiver: "listening",
      },
      body: { _tag: "accounts", result: [] },
    },
  ],
};

it.effect.each([
  { scopes: [AuthOrchestrationReadScope, AuthDiagnosticsReadScope], allowed: true },
  { scopes: [AuthOrchestrationReadScope], allowed: false },
])(
  "usage.read hands the request to the fleet read only with diagnostics read",
  ({ scopes, allowed }) =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const services = Layer.mergeAll(
        overrideService(UsageFederation.UsageFederation, {
          read: (input) => Effect.sync(() => calls.push(input)).pipe(Effect.as(usageFleetRead)),
        }),
      );
      const client = yield* RpcTest.makeClient(usageReadRpcs).pipe(
        Effect.provide(
          Ws.layerWsRpc(
            {
              sessionId: AuthSessionId.make("usage-test"),
              subject: "usage-test",
              method: "browser-session-cookie",
              scopes: [...scopes],
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      const request = {
        request: {
          _tag: "window" as const,
          query: { accountKey: AccountKey.make("claudeAgent:main:none"), windowId: "five_hour" },
        },
        reach: "fleet" as const,
      };
      const result = yield* client[WS_METHODS.usageRead](request).pipe(Effect.result);
      if (allowed) {
        assert.deepEqual(result, Result.succeed(usageFleetRead));
        assert.deepEqual(calls, [request]);
      } else {
        assert.equal(
          Result.isFailure(result) && result.failure._tag,
          "EnvironmentAuthorizationError",
        );
        assert.deepEqual(calls, []);
      }
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const switchListRpcs = pickWsRpcs([WS_METHODS.switchingListSwitches]);
const poolRpcs = pickWsRpcs([
  WS_METHODS.accountsConfirm,
  WS_METHODS.accountsUpdate,
  WS_METHODS.accountsReadBack,
  WS_METHODS.accountsResolveMismatch,
  WS_METHODS.accountsSubscribe,
  WS_METHODS.accountsPoolsSubscribe,
  WS_METHODS.accountsPoolsMerge,
  WS_METHODS.accountsPoolsEdit,
  WS_METHODS.accountsPoolsUndoConversion,
  WS_METHODS.accountsPoolsConvertAgain,
  WS_METHODS.accountsPoolsDismissNotice,
]);

it.effect.each([false, true])(
  "serves old and new account readers with provider management %s",
  (manage) =>
    Effect.gen(function* () {
      const scopes = manage
        ? [AuthOrchestrationReadScope, AuthProvidersManageScope]
        : [AuthOrchestrationReadScope];
      const environmentId = EnvironmentId.make("desk");
      const key = AccountKey.make("plan");
      const remote = AccountKey.make("remote");
      const home = AccountPoolKey.make("z-home");
      const office = AccountPoolKey.make("a-office");
      const stamp = { at: 100, by: environmentId };
      const existence = { removed: false, stamp };
      const at = DateTime.makeUnsafe(100);
      const registry: AccountRegistrySnapshot = {
        environmentId,
        machineScope: "any",
        signIns: [],
        pools: [],
        accounts: [
          {
            key,
            provider: "codex",
            plan: "plus",
            planKind: "individual",
            organizationId: null,
            scope: "personal",
            label: "Main",
            icon: "house",
            color: "#112233",
            poolOverride: null,
            createdAt: at,
            updatedAt: at,
          },
        ],
      };
      const snapshot: AccountPoolSnapshot = {
        state: "ready",
        conversion: null,
        book: {
          version: 1,
          instances: [],
          machineDefaults: [],
          accounts: [
            {
              key,
              provider: "codex",
              kind: "plan",
              owner: "personal",
              existence,
              settings: { name: "Main", icon: "house", color: "#112233", stamp },
            },
            {
              key: remote,
              provider: "codex",
              kind: "plan",
              owner: "org:acme",
              existence,
              settings: { name: "Away", icon: "star", color: "#123456", stamp },
            },
          ],
          pools: [office, home].map((id) => ({
            id,
            provider: "codex",
            existence: { ...existence, replacedBy: null },
            settings: {
              name: id === home ? "Home" : "Office",
              owner: id === home ? "personal" : "org:acme",
              switchAutomatically: true,
              keep: { _tag: "percent", left: 2 },
              stamp,
            },
          })),
          memberships: [
            ...[office, home].map((poolId) => ({
              poolId,
              accountKey: key,
              existence: { ...existence, crossingAcceptedAt: poolId === home ? null : 100 },
              settings: { backup: false, order: 0, keep: null, stamp },
            })),
            {
              poolId: office,
              accountKey: remote,
              existence: { ...existence, crossingAcceptedAt: null },
              settings: { backup: false, order: 0, keep: null, stamp },
            },
          ],
        },
      };
      const edit = { _tag: "renamePool", poolId: home, name: "New" } as const;
      const handled: string[] = [];
      const record = (method: string) =>
        Effect.sync(() => {
          handled.push(method);
        });
      const services = Layer.mergeAll(
        overrideService(AccountRegistry.AccountRegistry, {
          subscribe: () => Stream.succeed(registry),
          confirm: () => Effect.succeed(registry.accounts[0]!),
          update: () => Effect.succeed(registry.accounts[0]!),
        }),
        overrideService(AccountPoolStore.AccountPoolStore, {
          subscribe: () => Stream.succeed(snapshot),
          read: Effect.succeed(snapshot),
          edit: (input, author) => {
            assert.deepEqual(input, edit);
            assert.equal(author, "person");
            return record("edit");
          },
          merge: (book) => {
            assert.deepEqual(book, snapshot.book);
            return record("merge");
          },
          undoConversion: () => record("undo"),
          convertAgain: () => record("again"),
          dismissNotice: () => record("dismiss"),
        }),
      );
      const client = yield* RpcTest.makeClient(poolRpcs).pipe(
        Effect.provide(
          Ws.layerWsRpc(
            {
              sessionId: AuthSessionId.make("pools"),
              subject: "pools",
              method: "browser-session-cookie",
              scopes,
            },
            {},
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );
      assert.deepEqual(
        yield* client[WS_METHODS.accountsPoolsSubscribe]({}).pipe(
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
        snapshot,
      );
      assert.deepEqual(
        yield* client[WS_METHODS.accountsSubscribe]({}).pipe(
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
        {
          ...registry,
          hasPools: true,
          accounts: [{ ...registry.accounts[0]!, poolOverride: home }],
          pools: [
            {
              key: office,
              provider: "codex",
              scope: "work",
              organizationId: "acme",
              name: "Office",
              nameUpdatedAt: at,
              accountKeys: [remote],
            },
            {
              key: home,
              provider: "codex",
              scope: "personal",
              organizationId: null,
              name: "Home",
              nameUpdatedAt: at,
              accountKeys: [key],
            },
          ],
        },
      );
      if (manage) {
        const confirmed = yield* client[WS_METHODS.accountsConfirm]({
          instanceId: ProviderInstanceId.make("codex"),
          accountKey: key,
          label: "Main",
          icon: "house",
          color: "#112233",
          poolKey: office,
          poolOverride: true,
          boundaryOverride: false,
        });
        const updated = yield* client[WS_METHODS.accountsUpdate]({ accountKey: key });
        assert.deepEqual([confirmed.poolOverride, updated.poolOverride], [home, home]);
      }
      for (const call of [
        client[WS_METHODS.accountsPoolsEdit]({ edit }),
        client[WS_METHODS.accountsPoolsMerge]({ book: snapshot.book }),
        client[WS_METHODS.accountsPoolsUndoConversion]({}),
        client[WS_METHODS.accountsPoolsConvertAgain]({}),
        client[WS_METHODS.accountsPoolsDismissNotice]({}),
      ]) {
        if (manage) yield* call;
        else
          assert.containSubset(yield* Effect.flip(call), {
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthProvidersManageScope,
          });
      }
      assert.deepEqual(handled, manage ? ["edit", "merge", "undo", "again", "dismiss"] : []);
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.effect("account RPCs report no pool override for an account in its derived pool", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthProvidersManageScope];
    const environmentId = EnvironmentId.make("desk");
    const key = AccountKey.make("plan");
    const instanceId = ProviderInstanceId.make("codex");
    const poolId = AccountPoolKey.make("codex:personal");
    const stamp = { at: 100, by: environmentId };
    const existence = { removed: false, stamp };
    const at = DateTime.makeUnsafe(100);
    const entry = {
      key,
      provider: "codex" as const,
      plan: "plus",
      planKind: "individual" as const,
      organizationId: null,
      scope: "personal" as const,
      label: "Main",
      icon: "house" as const,
      color: "#112233",
      // A move the registry still remembers but the pools no longer show.
      poolOverride: AccountPoolKey.make("codex:org:acme"),
      createdAt: at,
      updatedAt: at,
    };
    const snapshot: AccountPoolSnapshot = {
      state: "ready",
      conversion: null,
      book: {
        version: 1,
        instances: [],
        machineDefaults: [],
        accounts: [
          {
            key,
            provider: "codex",
            kind: "plan",
            owner: "personal",
            existence,
            settings: { name: "Main", icon: "house", color: "#112233", stamp },
          },
        ],
        pools: [
          {
            id: poolId,
            provider: "codex",
            existence: { ...existence, replacedBy: null },
            settings: {
              name: null,
              owner: "personal",
              switchAutomatically: true,
              keep: { _tag: "percent", left: 2 },
              stamp,
            },
          },
        ],
        memberships: [
          {
            poolId,
            accountKey: key,
            existence: { ...existence, crossingAcceptedAt: null },
            settings: { backup: false, order: 0, keep: null, stamp },
          },
        ],
      },
    };
    const services = Layer.mergeAll(
      overrideService(AccountRegistry.AccountRegistry, {
        subscribe: () =>
          Stream.succeed({
            environmentId,
            machineScope: "any" as const,
            signIns: [],
            pools: [],
            accounts: [entry],
          }),
        confirm: () => Effect.succeed(entry),
        update: () => Effect.succeed(entry),
        resolveMismatch: () => Effect.succeed(entry),
        readBack: () =>
          Effect.succeed({
            instanceId,
            identity: {
              provider: "codex",
              accountKey: key,
              organizationId: null,
              planKind: "individual",
              plan: "plus",
              loginExpiresAt: null,
            },
            registered: entry,
            derivedPoolKey: poolId,
            machineVerdict: "allowed",
          }),
      }),
      overrideService(AccountPoolStore.AccountPoolStore, {
        subscribe: () => Stream.succeed(snapshot),
        read: Effect.succeed(snapshot),
      }),
    );
    const client = yield* RpcTest.makeClient(poolRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("derived-pool"),
            subject: "derived-pool",
            method: "browser-session-cookie",
            scopes,
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      ),
    );

    const subscribed = yield* client[WS_METHODS.accountsSubscribe]({}).pipe(
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
    const confirmed = yield* client[WS_METHODS.accountsConfirm]({
      instanceId,
      accountKey: key,
      label: "Main",
      icon: "house",
      color: "#112233",
      poolKey: poolId,
      poolOverride: false,
      boundaryOverride: false,
    });
    const updated = yield* client[WS_METHODS.accountsUpdate]({ accountKey: key });
    const readBack = yield* client[WS_METHODS.accountsReadBack]({ instanceId });
    const resolved = yield* client[WS_METHODS.accountsResolveMismatch]({
      instanceId,
      resolution: "registerAsNew",
    });

    assert.deepEqual(
      [subscribed.accounts[0], confirmed, updated, readBack.registered, resolved].map(
        (account) => account?.poolOverride,
      ),
      [null, null, null, null, null],
    );
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const switchLogFailure = new AccountSwitchingError({
  reason: "logUnavailable",
  message: "The account switch log cannot be read.",
});
const switchOutOfRange = new AccountSwitchingError({
  reason: "invalidRange",
  message: "The range must start within the last 35 days.",
});
const listedSwitch: AccountSwitchRecord = {
  switchId: "switch-1",
  threadId: ThreadId.make("thread-a"),
  environmentId: EnvironmentId.make("devbox-biruk"),
  runId: RunId.make("run-1"),
  threadTitle: "Fix the parser",
  provider: "codex",
  poolKey: AccountPoolKey.make("codex:personal"),
  fromAccountKey: AccountKey.make("codex:main:none"),
  toAccountKey: AccountKey.make("codex:spare:none"),
  fromInstanceId: ProviderInstanceId.make("codex-main"),
  toInstanceId: ProviderInstanceId.make("codex-spare"),
  at: DateTime.makeUnsafe("2026-12-20T10:00:00.000Z"),
  reason: "fiveHourLow",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};

it.effect.each([
  {
    name: "answers with the switch log's list",
    scopes: [AuthOrchestrationReadScope],
    answer: Effect.succeed({ switches: [listedSwitch] }),
    expected: Result.succeed({ switches: [listedSwitch] }),
    reads: 1,
  },
  {
    name: "passes the switch log's error through",
    scopes: [AuthOrchestrationReadScope],
    answer: Effect.fail(switchLogFailure),
    expected: { _tag: "AccountSwitchingError", reason: "logUnavailable" },
    reads: 1,
  },
  {
    name: "passes an out of range answer through as invalidRange",
    scopes: [AuthOrchestrationReadScope],
    answer: Effect.fail(switchOutOfRange),
    expected: { _tag: "AccountSwitchingError", reason: "invalidRange" },
    reads: 1,
  },
  {
    name: "is refused without orchestration read",
    scopes: [AuthDiagnosticsReadScope],
    answer: Effect.succeed({ switches: [listedSwitch] }),
    expected: { _tag: "EnvironmentAuthorizationError" },
    reads: 0,
  },
])("switching.listSwitches $name", ({ scopes, answer, expected, reads }) =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const services = Layer.mergeAll(
      overrideService(AccountSwitchLog.AccountSwitchLog, {
        list: (input) => Effect.sync(() => calls.push(input)).pipe(Effect.andThen(answer)),
      }),
    );
    const client = yield* RpcTest.makeClient(switchListRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("switching-test"),
            subject: "switching-test",
            method: "browser-session-cookie",
            scopes,
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      ),
    );
    const request = {
      since: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
      accountKeys: [AccountKey.make("codex:main:none")],
      limit: 5,
    };
    const result = yield* client[WS_METHODS.switchingListSwitches](request).pipe(Effect.result);
    if (Result.isResult(expected)) {
      assert.deepEqual(result, expected);
    } else {
      assert.isTrue(Result.isFailure(result));
      assert.containSubset(Result.isFailure(result) ? result.failure : {}, expected);
    }
    assert.deepEqual(
      calls,
      Array.from({ length: reads }, () => request),
    );
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const identityConfigTags = [WS_METHODS.serverGetConfig, WS_METHODS.subscribeServerConfig] as const;
const identityConfigRpcs = pickWsRpcs(identityConfigTags);

it.effect.each(identityConfigTags)("requires orchestration read scope for %s", (method) =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(identityConfigRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("identity-scope-test"),
            subject: "identity-scope-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.merge(RpcAuthorization.layer([]))),
      ),
    );
    const denied = yield* method === WS_METHODS.serverGetConfig
      ? client[method]({}).pipe(Effect.flip)
      : client[method]({}).pipe(Stream.runHead, Effect.flip);
    assert.instanceOf(denied, EnvironmentAuthorizationError);
    assert.equal(denied.requiredScope, AuthOrchestrationReadScope);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const accountChanges = pickWsRpcs([
  WS_METHODS.providerConsumeResetCredit,
  WS_METHODS.serverUpdateSettings,
]);
const desk = EnvironmentId.make("desk");
const localKey = AccountKey.make("local");
const localCopy = ProviderInstanceId.make("local-copy");
const localAccounts: AccountRegistrySnapshot = {
  environmentId: desk,
  machineScope: "any",
  pools: [],
  accounts: [
    {
      key: localKey,
      provider: "codex",
      planKind: "individual",
      plan: "plus",
      scope: "personal",
      organizationId: "workspace",
      createdAt: DateTime.makeUnsafe(0),
      updatedAt: DateTime.makeUnsafe(0),
      poolOverride: null,
      label: null,
      icon: "house",
      color: "#123456",
    },
  ],
  signIns: [
    {
      accountKey: localKey,
      instanceId: localCopy,
      origin: "addAccount",
      status: "signedIn",
      observedAccountKey: null,
      mismatchKind: null,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: true,
      checkedAt: null,
    },
  ],
};
const accountClient = Effect.gen(function* () {
  const scopes = [AuthSettingsWriteScope, AuthProvidersManageScope];
  return yield* RpcTest.makeClient(accountChanges).pipe(
    Effect.provide(
      Ws.layerWsRpc(
        {
          sessionId: AuthSessionId.make("change"),
          subject: "user",
          method: "browser-session-cookie",
          scopes,
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});

it.effect.each(["ready", "converting", "notConverted", "undone", "readOnly"] as const)(
  "the old switch edits only local pools when state is %s",
  (state) =>
    Effect.gen(function* () {
      const stamp = { at: 1, by: desk };
      const ids = ["first", "second", "remote", "removed"].map((id) => AccountPoolKey.make(id));
      const snapshot: AccountPoolSnapshot = {
        state,
        conversion: null,
        book: {
          version: 1,
          accounts: [],
          instances: [],
          machineDefaults: [],
          pools: ids.map((id) => ({
            id,
            provider: "codex",
            existence: { stamp, removed: false, replacedBy: null },
            settings: {
              owner: "personal",
              name: null,
              stamp,
              switchAutomatically: true,
              keep: { _tag: "percent", left: 2 },
            },
          })),
          memberships: ids.map((poolId) => ({
            poolId,
            accountKey: poolId === "remote" ? AccountKey.make("remote") : localKey,
            existence: { stamp, removed: poolId === "removed", crossingAcceptedAt: null },
            settings: { backup: false, keep: null, stamp, order: 0 },
          })),
        },
      };
      const storage = yield* PoolConversionRun.open();
      const fs = yield* FileSystem.FileSystem;
      let writes = 0;
      const { service } = yield* AccountPoolStore.open({
        environmentId: desk,
        changes: yield* Semaphore.make(1),
        storage,
        registry: () => storage.initial,
        saveRegistry: storage.store.write,
        onRestore: () => Effect.void,
      }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              ++writes === 2
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      description: "Interrupted write",
                    }),
                  )
                : fs.rename(from, to),
          }),
        ),
      );
      yield* service.merge(snapshot.book);
      const client = yield* accountClient.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({}),
            overrideService(AccountRegistry.AccountRegistry, {
              subscribe: () => Stream.succeed(localAccounts),
            }),
            Layer.succeed(AccountPoolStore.AccountPoolStore, {
              ...service,
              read: Effect.succeed(snapshot),
            }),
          ),
        ),
      );
      const update = (automatic: boolean) =>
        client[WS_METHODS.serverUpdateSettings]({
          patch: { accountSwitching: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic } },
        });
      const switches = service.read.pipe(
        Effect.map(({ book }) =>
          Object.fromEntries(book.pools.map((p) => [p.id, p.settings.switchAutomatically])),
        ),
      );
      const before = { first: true, second: true, remote: true, removed: true };
      yield* update(true);
      if (state === "ready") {
        assert.equal((yield* Effect.flip(update(false)))._tag, "ServerSettingsError");
        assert.deepEqual(yield* switches, before);
      }
      yield* update(false);
      yield* update(false);
      assert.deepEqual(
        yield* switches,
        state === "ready" ? { ...before, first: false, second: false } : before,
      );
      yield* update(true);
      assert.deepEqual(yield* switches, before);
      assert.equal(writes, state === "ready" ? 4 : 1);
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.effect.each([
  "copy",
  "refreshFailed",
  "redemptionFailed",
  "unnamedRefreshFailed",
  "hub",
  "ambiguous",
  "unknown",
  "noCredit",
  "fallback",
  "unchanged",
  "alreadyRedeemed",
  "nothingToReset",
] as const)("reset credit through %s clears only confirmed refills", (route) =>
  Effect.gen(function* () {
    const sourceId = UsageLimitSourceId.make("hub");
    const failure =
      route === "refreshFailed" || route === "redemptionFailed" || route === "unnamedRefreshFailed";
    const hub = !failure && route !== "copy" && route !== "noCredit";
    const outcome =
      route === "noCredit" || route === "alreadyRedeemed" || route === "nothingToReset"
        ? route
        : "reset";
    const creditId = "session";
    const changes: unknown[] = [];
    let redeemed = false;
    const limits = () => ({
      checkedAt:
        redeemed && route !== "unchanged" ? "2026-12-26T11:01:00.000Z" : "2026-12-26T11:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session" as const,
          label: "session",
          usedPercent: redeemed ? 0 : 100,
        },
        {
          id: "seven_day",
          kind: "weekly" as const,
          label: "week",
          usedPercent: route === "fallback" ? 100 : 50,
        },
      ],
      ...(!redeemed
        ? {
            resetCredits: {
              availableCount: 1,
              nextCreditId: creditId,
              options: [
                {
                  creditId,
                  availableCount: 1,
                  label: "session",
                  description: "session",
                  ...(route === "fallback" ||
                  route === "unchanged" ||
                  route === "unnamedRefreshFailed"
                    ? {}
                    : { clears: ["five_hour"] }),
                },
              ],
            },
          }
        : {}),
    });
    const registry =
      route === "ambiguous"
        ? {
            ...localAccounts,
            accounts: [
              ...localAccounts.accounts,
              { ...localAccounts.accounts[0]!, key: AccountKey.make("second") },
            ],
          }
        : localAccounts;
    const request = { sourceId, accountId: "acct", creditId };
    const driverKind = ProviderDriverKind.make(failure ? "claudeAgent" : "codex");
    const instance = makeTestProviderInstance({ instanceId: localCopy, driverKind });
    const client = yield* accountClient.pipe(
      Effect.provide(
        Layer.mergeAll(
          overrideService(AccountRegistry.AccountRegistry, {
            subscribe: () => Stream.succeed(registry),
          }),
          overrideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (id) => {
              assert.equal(id, localCopy);
              assert.isFalse(hub);
              return Effect.succeed({
                ...instance,
                snapshot: {
                  ...instance.snapshot,
                  getSnapshot: Effect.sync(() =>
                    makeTestServerProvider({ instanceId: id, usageLimits: limits() }),
                  ),
                },
                consumeResetCredit: (id) => {
                  assert.equal(id, creditId);
                  if (failure) {
                    return Effect.fail(
                      new ProviderDriverError({
                        instanceId: localCopy,
                        driver: driverKind,
                        detail:
                          route === "redemptionFailed"
                            ? "Claude could not redeem the reset."
                            : "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
                        ...(route !== "redemptionFailed" && { resetApplied: true as const }),
                      }),
                    );
                  }
                  redeemed = true;
                  return Effect.succeed(outcome);
                },
              });
            },
          }),
          overrideService(UsageLimitSources.UsageLimitSources, {
            current: Effect.sync(() => [
              {
                kind: "cliproxy" as const,
                id: sourceId,
                label: "Hub",
                checkedAt: limits().checkedAt,
                accounts: [
                  {
                    id: "acct",
                    driver: ProviderDriverKind.make("codex"),
                    workspaceId: route === "unknown" ? "different" : "workspace",
                    usageLimits: limits(),
                  },
                ],
              },
            ]),
            consumeResetCredit: (input) => {
              assert.isTrue(hub);
              assert.deepEqual(input, request);
              redeemed = true;
              return Effect.succeed({ outcome });
            },
          }),
        ),
      ),
      Effect.provideService(ConfirmedLimitsSlot, {
        current: {
          list: () => Effect.die("unexpected list"),
          record: () => Effect.die("unexpected record"),
          clear: (key, windows) =>
            Effect.sync(() => {
              changes.push([key, windows]);
            }),
        },
      }),
    );
    const consume = client[WS_METHODS.providerConsumeResetCredit](
      hub ? request : { instanceId: localCopy, creditId },
    );
    if (failure) assert.equal((yield* Effect.flip(consume))._tag, "ProviderSetupError");
    else assert.deepEqual(yield* consume, { outcome });
    assert.deepEqual(
      changes,
      ["copy", "hub", "fallback", "refreshFailed"].includes(route)
        ? [[localKey, { windowIds: ["five_hour"], unnamed: false }]]
        : [],
    );
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const launchThreadRpcs = pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.launchThread]);

it.effect("launchThread hands the launch service a new thread's initial account settings", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
    const services = Layer.mergeAll(
      overrideService(ServerRuntimeStartup.ServerRuntimeStartup, {
        enqueueCommand: (effect) => effect,
      }),
      overrideService(ThreadLaunchService.ThreadLaunchService, {
        resolveClientWorkspaceStrategy: () => Effect.succeed({ type: "root" }),
        checkWorktreeBase: () => Effect.void,
        // Failing right after the capture keeps the test off the launch result's projection.
        launch: (input) =>
          Effect.sync(() => launched.push(input)).pipe(
            Effect.andThen(
              Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "captured",
                }),
              ),
            ),
          ),
      }),
    );
    const client = yield* RpcTest.makeClient(launchThreadRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("launch-account-mode-test"),
            subject: "launch-account-mode-test",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      ),
    );
    const launch = {
      commandId: CommandId.make("command-launch-account-mode"),
      projectId: ProjectId.make("project-launch-account-mode"),
      title: "New thread",
      modelSelection: { instanceId: ProviderInstanceId.make("claude-main"), model: "sonnet" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    } as const;
    const accountMode = {
      _tag: "returnAtReset" as const,
      accountKey: AccountKey.make("account:main"),
      at: DateTime.makeUnsafe("2026-12-22T18:00:00.000Z"),
    };
    const account = {
      choice: { _tag: "picked" as const, accountKey: AccountKey.make("account:spare") },
      poolId: AccountPoolKey.make("pool:work"),
      crossings: [
        {
          target: { _tag: "pool" as const, poolId: AccountPoolKey.make("pool:work") },
          fromOwner: "personal" as const,
          toOwner: "org:work" as const,
        },
      ],
    };

    yield* Effect.flip(
      client[ORCHESTRATION_V2_WS_METHODS.launchThread]({ ...launch, ...account, accountMode }),
    );
    yield* Effect.flip(client[ORCHESTRATION_V2_WS_METHODS.launchThread](launch));

    assert.lengthOf(launched, 2);
    assert.deepEqual(launched[0]?.accountMode, accountMode);
    assert.deepInclude(launched[0], account);
    assert.notProperty(launched[1], "accountMode");
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const dispatchCommandRpcs = pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.dispatchCommand]);

it.effect("a person's Stop holds the chat's timed messages before it reaches the run", () =>
  Effect.gen(function* () {
    const steps: Array<string> = [];
    const services = Layer.mergeAll(
      overrideService(ServerRuntimeStartup.ServerRuntimeStartup, {
        enqueueCommand: () =>
          Effect.sync(() => steps.push("stop")).pipe(Effect.andThen(Effect.interrupt)),
      }),
      overrideService(SendLater.SendLaterService, {
        holdStopped: (threadId) => Effect.sync(() => void steps.push(`hold ${threadId}`)),
      }),
    );
    const client = yield* RpcTest.makeClient(dispatchCommandRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("stop-holds-test"),
            subject: "stop-holds-test",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      ),
    );
    yield* Effect.exit(
      client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "run.interrupt",
        commandId: CommandId.make("command-stop"),
        threadId: ThreadId.make("thread-stop"),
        runId: RunId.make("run-stop"),
      }),
    );
    assert.deepEqual(steps, ["hold thread-stop", "stop"]);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const dispatchPreviewRpcs = pickWsRpcs([WS_METHODS.dispatchInstructionPreview]);

it.effect("dispatchInstruction.preview answers from the service the server composes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-dispatch-instruction-" });
    const preview = {
      confirm: "instruction give notes-ux thread=thread:driver digest=sha256:4ca0",
      digest: "sha256:4ca0",
      account: "server.login",
    };
    const printed = JSON.stringify({
      v: 1,
      type: "instruction-preview",
      ok: true,
      ...preview,
      pair: "none",
    });
    const command = path.join(home, "dp");
    yield* fs.writeFileString(
      command,
      `#!/bin/sh\n/bin/cat >/dev/null\nprintf '%s' '${printed}'\n`,
    );
    yield* fs.chmod(command, 0o755);
    const services = layerDispatchInstructions.pipe(
      // A preview reads no thread.
      Layer.provide(
        Layer.succeed(
          ThreadManagement.ThreadManagementService,
          {} as ThreadManagement.ThreadManagementService["Service"],
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { PATH: home, DISPATCH_INITIATIVES_ROOT: home }),
          Layer.succeed(HostProcess.Username, "server.login"),
        ),
      ),
    );
    const client = yield* RpcTest.makeClient(dispatchPreviewRpcs).pipe(
      Effect.provide(
        Ws.layerWsRpc(
          {
            sessionId: AuthSessionId.make("dispatch-preview-test"),
            subject: "dispatch-preview-test",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
          },
          {},
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      ),
    );

    assert.deepEqual(
      yield* client[WS_METHODS.dispatchInstructionPreview]({
        slug: "notes-ux",
        threadId: ThreadId.make("thread:driver"),
        kind: "stop",
        text: "",
      }),
      preview,
    );
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

const LINKED_ENVIRONMENTS_REFUSED = "Example Corp's policy does not allow linked environments.";
const sameMachineTags = [WS_METHODS.peerLinksSameMachine, WS_METHODS.peerLinksLink] as const;
const sameMachineRpcs = pickWsRpcs(sameMachineTags);

it.effect(
  "peerLinks.sameMachine lists other servers here to a session that reads access, and links pass the login on",
  () =>
    Effect.gen(function* () {
      const work = {
        environmentId: EnvironmentId.make("environment-work"),
        label: "Work",
        origin: "http://127.0.0.1:3774",
        login: "work",
        linked: false,
      };
      const linked = {
        environmentId: work.environmentId,
        label: "Work",
        urls: [work.origin],
        access: "auto" as const,
        linkedAt: DateTime.makeUnsafe("2026-12-16T00:00:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2027-01-15T00:00:00.000Z"),
        lastReachedAt: null,
        lastError: null,
      };
      let enabled = true;
      const linkInputs: Array<unknown> = [];
      const services = Layer.mergeAll(
        overrideService(SameMachineDiscovery.SameMachineDiscovery, {
          list: Effect.suspend(() =>
            enabled
              ? Effect.succeed([work])
              : Effect.fail(
                  new PeerLinkError({
                    reason: "disabled",
                    message: LINKED_ENVIRONMENTS_REFUSED,
                  }),
                ),
          ),
          link: (input) => Effect.sync(() => linkInputs.push(input)).pipe(Effect.as(linked)),
        }),
        overrideService(PeerLinks.PeerLinks, {
          link: () => Effect.die("links go through the same-machine check"),
        }),
      );
      const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        Effect.gen(function* () {
          return yield* RpcTest.makeClient(sameMachineRpcs).pipe(
            Effect.provide(
              Ws.layerWsRpc(
                {
                  sessionId: AuthSessionId.make("same-machine-test"),
                  subject: "same-machine-test",
                  method: "browser-session-cookie",
                  scopes: [...scopes],
                },
                {},
                yield* ServerBrowser.ServerBrowser,
                () => Effect.void,
                { secretReferences: true },
              ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
            ),
          );
        });

      const reader = yield* clientWith([AuthAccessReadScope]);
      assert.deepEqual(yield* reader[WS_METHODS.peerLinksSameMachine]({}), [work]);
      const notAWriter = yield* reader[WS_METHODS.peerLinksLink]({
        url: work.origin,
        pairingCode: "CODE-1234",
        access: "auto",
      }).pipe(Effect.flip);
      assert.equal(notAWriter._tag, "EnvironmentAuthorizationError");

      const threadsOnly = yield* clientWith([AuthOrchestrationReadScope]);
      const unread = yield* threadsOnly[WS_METHODS.peerLinksSameMachine]({}).pipe(Effect.flip);
      assert.equal(unread._tag, "EnvironmentAuthorizationError");

      const writer = yield* clientWith([AuthAccessReadScope, AuthAccessWriteScope]);
      const input = {
        url: work.origin,
        pairingCode: "CODE-1234",
        access: "auto" as const,
        expectedEnvironmentId: work.environmentId,
        expectedLogin: "work",
      };
      assert.deepEqual(yield* writer[WS_METHODS.peerLinksLink](input), linked);
      assert.deepEqual(linkInputs, [input]);

      enabled = false;
      const off = yield* reader[WS_METHODS.peerLinksSameMachine]({}).pipe(Effect.flip);
      assert.deepInclude(off, {
        _tag: "PeerLinkError",
        reason: "disabled",
        message: LINKED_ENVIRONMENTS_REFUSED,
      });
    }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

/* oxlint-disable t3code/no-mock-soup-in-tests -- the real question wiring and settling sweep run here; their neighbours need a provider, a coordinator and git. */
const FAKE_QUESTION_DP = `${import.meta.dirname}/questions/fixtures/fake-dp-question.sh`;
const QUESTION_ID = "111111111111-1";
const ASKER = ThreadId.make("thread-kite");
const ASKER_PROJECT = ProjectId.make("project:kite");
const OPEN_QUESTION = {
  id: QUESTION_ID,
  question: "Which colour should the sample kite be?",
  for: "person",
  places: [ASKER],
  raisedAt: "2026-03-09T11:00:00Z",
  state: "open",
  options: [{ key: "red", label: "Red" }],
};
const COMPACTED_TRANSCRIPT = [
  { subtype: "compact_boundary", timestamp: "2026-03-09T09:00:00Z" },
  { isCompactSummary: true, message: { content: "Kept: the kite is red." } },
]
  .map((line) => `${JSON.stringify(line)}\n`)
  .join("");
const OLD_READY = {
  threadId: ASKER,
  source: "report",
  failed: false,
  what: "Kite export",
  how: "Press Export.",
  link: null,
  installedOn: [],
  reportedAt: "2026-03-01T00:00:00.000Z",
  doneAt: null,
  agedOutAt: "2026-03-08T00:00:00.000Z",
} as const;
const questionTags = [
  WS_METHODS.questionInboxSubscribe,
  WS_METHODS.questionInboxAnswer,
  WS_METHODS.questionInboxNotNeeded,
  WS_METHODS.questionInboxUndo,
  WS_METHODS.readyToTryDone,
  WS_METHODS.readyToTryUndoDone,
  WS_METHODS.readyToTryOlder,
  WS_METHODS.threadKeptSummary,
] as const;
const questionRpcs = pickWsRpcs(questionTags);

/** The server's question wiring over the stand-in dp, reached through its real calls. */
const makeQuestionHarness = Effect.fnUntraced(function* (
  options: {
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly broken?: "typed yes" | "list";
    /** Makes the asker's chat Chief's, one whose messages cannot be quoted. */
    readonly askerIsChief?: boolean;
  } = {},
) {
  const scopes = options.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-questions-" });
  yield* fs.makeDirectory(path.join(root, "bin"));
  // As dp does, stops listing the question once its answer is recorded.
  yield* fs.writeFileString(
    path.join(root, "bin", "dp"),
    `#!/bin/sh\n'${FAKE_QUESTION_DP}' "$@" || exit\n[ "$2" != answer ] || echo '[]' > "$FAKE_DP_DIR/out"\n`,
  );
  yield* fs.chmod(path.join(root, "bin", "dp"), 0o755);
  yield* fs.makeDirectory(path.join(root, "initiatives", ".questions", "open"), {
    recursive: true,
  });
  yield* fs.writeFileString(path.join(root, "out"), JSON.stringify([OPEN_QUESTION]));
  const transcriptPath = path.join(root, "asker.jsonl");
  yield* fs.writeFileString(transcriptPath, COMPACTED_TRANSCRIPT);

  const sent: Array<readonly [ThreadId, string]> = [];
  const readyCalls: Array<readonly [string, ThreadId]> = [];
  const logs: Array<string> = [];
  const typed = yield* Deferred.make<string>();

  const doubles = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(
          threadId === ASKER ? makeTestThreadShell({ id: ASKER, projectId: ASKER_PROJECT }) : null,
        ),
      sendToThread: (input) =>
        Effect.gen(function* () {
          if (input.threadId !== ASKER || input.projectId !== ASKER_PROJECT) {
            return yield* Effect.die(`posted to the wrong chat: ${input.threadId}`);
          }
          sent.push([input.threadId, input.text]);
          yield* fs.writeFileString(
            transcriptPath,
            `${JSON.stringify({
              type: "user",
              uuid: "u-1",
              timestamp: DateTime.formatIso(yield* DateTime.now),
              message: { role: "user", content: [{ type: "text", text: input.text }] },
            })}\n`,
            { flag: "a" },
          );
          return {} as never;
        }).pipe(Effect.orDie),
    }),
    Layer.mock(PluginThreadIndex.PluginThreadIndex)({
      claudeTranscript: (threadId) =>
        Effect.succeed(threadId === ASKER ? { sessionId: "session-kite", transcriptPath } : null),
      checkouts: Effect.succeed([]),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: () =>
        Effect.succeed({ openQuestionCount: 0, pendingRuntimeRequest: null } as never),
      getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
      getThreadTitles: () => Effect.succeed({ [ASKER]: "Kite thread" }),
      findThread: (threadId) =>
        Effect.succeed(
          threadId === ASKER
            ? ({ title: "Kite thread", deletedAt: null, settledOverride: null } as never)
            : null,
        ),
    }),
    Layer.succeed(ExternalSessionHolds, { heldBy: () => null }),
    Layer.succeed(CoordinatorService.CoordinatorService, {
      ...CoordinatorService.unavailable,
      isCoordinatorThread: () => Effect.succeed(options.askerIsChief === true),
      isOverseen: () => Effect.succeed(false),
      remoteOversightOf: () => Effect.succeed(null),
    }),
    Layer.mock(CoordinatorCalls)({ routeQuestions: () => {}, changes: Stream.never }),
    Layer.mock(CoordinatorStore)({ listRecords: () => Effect.succeed([]) }),
    Layer.succeed(CoordinatorRegistry, {
      coordinatorThreadId: Effect.succeed(null),
      overseenThreadIds: Effect.succeed([]),
      get changes() {
        if (options.broken === "list") throw new Error("the registry broke");
        return Stream.never;
      },
    } as unknown as CoordinatorRegistry["Service"]),
    Layer.succeed(ReadyToTry.ReadyToTry, {
      report: () => Effect.die("no report is made here"),
      withdraw: () => Effect.die("nothing is withdrawn here"),
      markDone: (threadId) => Effect.sync(() => void readyCalls.push(["done", threadId])),
      undoDone: (threadId) => Effect.sync(() => void readyCalls.push(["undoDone", threadId])),
      list: Effect.succeed([OLD_READY]),
      triedMarks: () => Effect.succeed(new Map()),
      installedVersion: () => Effect.succeed(null),
      changes: Stream.never,
    }),
    Layer.mock(EventSink.EventSinkV2)({
      latestSequence: () =>
        options.broken === "typed yes" ? Effect.die("the event log broke") : Effect.succeed(0),
      stream: () =>
        Stream.fromEffect(Deferred.await(typed)).pipe(
          Stream.mapEffect((text) =>
            Effect.map(
              DateTime.now,
              (at) =>
                ({
                  sequence: 1,
                  event: {
                    type: "message.updated",
                    threadId: ASKER,
                    payload: {
                      id: MessageId.make("message:typed"),
                      threadId: ASKER,
                      runId: null,
                      role: "user",
                      createdBy: "user",
                      creationSource: "web",
                      text,
                      attachments: [],
                      createdAt: at,
                      updatedAt: at,
                    },
                  },
                }) as never,
            ),
          ),
          Stream.concat(Stream.never),
        ),
    }),
    ServerSettings.ServerSettingsService.layerTest(
      options.askerIsChief === true ? { chiefThreadId: ASKER } : {},
    ),
    Layer.succeed(ChiefService, {
      ...Chief.unavailable,
      current: Effect.succeed(
        options.askerIsChief ? { threadId: ASKER, environmentId: desk, on: true } : null,
      ),
    }),
    ProcessRunner.layer,
    NodeCrypto.layerDigest,
    Layer.succeed(HostProcess.HomeDirectory, root),
    Layer.succeed(HostProcess.Environment, {
      PATH: `${path.join(root, "bin")}:/usr/bin:/bin`,
      FAKE_DP_DIR: root,
      DISPATCH_INITIATIVES_ROOT: path.join(root, "initiatives"),
    }),
  );
  const built = yield* Layer.build(
    layerQuestions.pipe(Layer.provideMerge(layerQuestionHolds), Layer.provideMerge(doubles)),
  ).pipe(
    Effect.provide(
      Logger.layer([
        Logger.make(({ message }) => {
          logs.push(String(Array.isArray(message) ? message[0] : message));
        }),
      ]),
    ),
  );
  const client = yield* RpcTest.makeClient(questionRpcs).pipe(
    Effect.provide(
      Ws.layerWsRpc(
        {
          sessionId: AuthSessionId.make("question-test"),
          subject: "question-test",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(
        Layer.merge(RpcAuthorization.layer(scopes)),
        Layer.provide(Layer.succeedContext(built)),
      ),
    ),
  );
  const states = yield* Queue.unbounded<QuestionInboxState>();
  const subscribe = client[WS_METHODS.questionInboxSubscribe]({}).pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped({ startImmediately: true }),
  );

  return {
    client,
    built,
    logs,
    sent,
    readyCalls,
    typeInChat: (text: string) => Deferred.succeed(typed, text),
    subscribe,
    nextState: Queue.take(states),
    transcriptPath,
    /** Every dp call that is not a read of the list. */
    dpWrites: fs.readFileString(path.join(root, "calls.log")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((log) =>
        log.split("\n").filter((line) => line !== "" && !line.startsWith("question\tlist")),
      ),
    ),
  };
});

/** The real settling sweep over one quiet thread whose pull request merged, reading `built`'s holds. */
const startSettlingMergedThread = Effect.fnUntraced(function* (built: Context.Context<never>) {
  const settled = yield* Queue.unbounded<ThreadId>();
  const swept = yield* Queue.unbounded<void>();
  const lastActive = DateTime.makeUnsafe("2026-03-09T10:00:00.000Z");
  const thread = {
    ...makeTestThreadShell({
      id: ASKER,
      projectId: ASKER_PROJECT,
      status: "idle",
      latestUserMessageAt: lastActive,
      activityRunStatus: null,
      latestRunCompletedAt: null,
      snoozedUntil: null,
      pullRequests: [
        {
          host: "example.test",
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
          source: "manual",
          linkedAt: "2026-03-09T09:00:00.000Z",
          snapshot: {
            state: "merged",
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-03-09T11:00:00.000Z",
            syncedAt: "2026-03-09T11:00:00.000Z",
            mergedAt: "2026-03-09T11:00:00.000Z",
          },
          stack: null,
        },
      ],
    }),
    latestResumingMessageAt: lastActive,
  };
  const project = makeTestProjectShell({ id: ASKER_PROJECT });
  const service = yield* ThreadSettlementService.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        PendingSettleScripts.layer,
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed([project]),
          getShell: () => Effect.succeedSome(project),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getSettlementCandidates: () =>
            Queue.offer(swept, undefined).pipe(Effect.as([thread] as never)),
          getThreadsWithPullRequests: () => Effect.succeed([thread] as never),
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              projects: [project],
              threads: [],
              archivedThreads: [],
            } as never),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamReactorEvents: () => Stream.never,
          dispatch: (command) =>
            command.type === "thread.auto-settle"
              ? Queue.offer(settled, command.threadId).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] }),
                )
              : Effect.die(`unexpected command ${command.type}`),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          closeOnSettle: () => Effect.void,
          hasActiveSubprocess: () => Effect.succeed(false),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(GitManager.GitManager)({
          branchPullRequest: () => Effect.succeed(null),
          invalidateStatus: () => Effect.void,
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          subscribeMerges: Effect.succeed(Stream.never),
          subscribeRefreshes: Stream.never,
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
        }),
        ServerSettings.ServerSettingsService.layerTest({ sidebarAutoSettleOnMerge: true }),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(1)),
        ),
      ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
    Effect.provideService(SettlementHolds, Context.get(built, SettlementHolds)),
  );
  yield* service.start();
  yield* Queue.take(swept);
  yield* service.drain;
  return { settled, drain: service.drain };
});
/* oxlint-enable t3code/no-mock-soup-in-tests */

it.live("answers through a client, drops the question, then settles its merged thread", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness();
    yield* h.subscribe;
    const first = yield* h.nextState;
    assert.deepEqual(
      first.questions.map((question) => question.id),
      [QUESTION_ID],
    );
    const settlement = yield* startSettlingMergedThread(h.built);
    assert.strictEqual(yield* Queue.size(settlement.settled), 0);

    yield* h.client[WS_METHODS.questionInboxAnswer]({ id: QUESTION_ID, optionKey: "red" });

    let next = yield* h.nextState;
    while (next.questions.length > 0) next = yield* h.nextState;
    assert.strictEqual(next.questionTotal, 0);
    assert.strictEqual(yield* Queue.take(settlement.settled), ASKER);
    assert.strictEqual(h.sent.length, 1);
    assert.include(h.sent[0]![1], "Answer: Red");
    assert.deepEqual(yield* h.dpWrites, [
      [
        "question",
        "answer",
        QUESTION_ID,
        "red",
        "--actor",
        "person",
        "--from-turn",
        `${h.transcriptPath}:u-1`,
      ].join("\t"),
    ]);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("passes not needed, undo, done and undo done through, and returns older entries", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness();
    yield* h.client[WS_METHODS.questionInboxUndo]({ id: QUESTION_ID });
    assert.deepEqual(yield* h.dpWrites, [["question", "undo", QUESTION_ID].join("\t")]);

    yield* h.client[WS_METHODS.readyToTryDone]({ threadId: ASKER });
    yield* h.client[WS_METHODS.readyToTryUndoDone]({ threadId: ASKER });
    assert.deepEqual(h.readyCalls, [
      ["done", ASKER],
      ["undoDone", ASKER],
    ]);

    assert.deepEqual(yield* h.client[WS_METHODS.readyToTryOlder]({}), {
      items: [{ ...OLD_READY, threadTitle: "Kite thread", settled: false }],
    });

    yield* h.client[WS_METHODS.questionInboxNotNeeded]({ id: QUESTION_ID });
    assert.strictEqual(h.sent.length, 1);
    assert.include(h.sent[0]![1], "Not needed");
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("sends a read-only client the list and refuses every change", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness({ scopes: [AuthOrchestrationReadScope] });
    yield* h.subscribe;
    assert.strictEqual((yield* h.nextState).questionTotal, 1);

    const changes = [
      h.client[WS_METHODS.questionInboxAnswer]({ id: QUESTION_ID, optionKey: "red" }),
      h.client[WS_METHODS.questionInboxNotNeeded]({ id: QUESTION_ID }),
      h.client[WS_METHODS.questionInboxUndo]({ id: QUESTION_ID }),
      h.client[WS_METHODS.readyToTryDone]({ threadId: ASKER }),
      h.client[WS_METHODS.readyToTryUndoDone]({ threadId: ASKER }),
    ];
    for (const change of changes) {
      const refusal = yield* Effect.flip(change);
      assert.propertyVal(refusal, "_tag", "EnvironmentAuthorizationError");
      assert.propertyVal(refusal, "requiredPermission", AuthOrchestrationOperateScope);
    }
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.readyCalls, []);
    assert.deepEqual(yield* h.dpWrites, []);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("tells what a compaction kept from the thread's own transcript, or nothing", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness({ scopes: [AuthOrchestrationReadScope] });
    const kept = (threadId: ThreadId, completedAt: string) =>
      h.client[WS_METHODS.threadKeptSummary]({ threadId, completedAt });

    assert.deepEqual(yield* kept(ASKER, "2026-03-09T09:00:05.000Z"), {
      text: "Kept: the kite is red.",
    });
    assert.deepEqual(yield* kept(ASKER, "2026-03-09T08:00:00.000Z"), { text: null });
    assert.deepEqual(yield* kept(ASKER, "not a time"), { text: null });
    assert.deepEqual(yield* kept(ThreadId.make("thread-string"), "2026-03-09T09:00:05.000Z"), {
      text: null,
    });
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("sends the reason a typed yes was refused with the list", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness({ askerIsChief: true });
    yield* h.subscribe;
    assert.isNull((yield* h.nextState).lastRefusal);

    yield* h.typeInChat("yes");

    let next = yield* h.nextState;
    while (next.lastRefusal === null) next = yield* h.nextState;
    assert.strictEqual(
      next.lastRefusal.detail,
      "Chief's chat can't take a typed yes. Press the button instead.",
    );
    assert.deepEqual(yield* h.dpWrites, []);
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("keeps serving the list when the typed yes cannot start", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness({ broken: "typed yes" });
    yield* h.subscribe;

    assert.strictEqual((yield* h.nextState).questionTotal, 1);
    assert.include(h.logs, "Could not start the typed yes");
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);

it.live("keeps the server running, holding nothing, when the list cannot start", () =>
  Effect.gen(function* () {
    const h = yield* makeQuestionHarness({ broken: "list" });

    assert.include(h.logs, "Could not start the question list");
    const refusal = yield* h.client[WS_METHODS.questionInboxSubscribe]({}).pipe(
      Stream.runHead,
      Effect.flip,
    );
    assert.propertyVal(refusal, "reason", "failed");
    assert.deepEqual(yield* Context.get(h.built, SettlementHolds).read, {
      withOpenQuestion: new Set<ThreadId>(),
      awaitingReady: new Set<ThreadId>(),
    });
    assert.deepEqual(
      yield* h.client[WS_METHODS.threadKeptSummary]({
        threadId: ASKER,
        completedAt: "2026-03-09T09:00:05.000Z",
      }),
      { text: "Kept: the kite is red." },
    );
  }).pipe(Effect.provide(Layer.fresh(layerAllRpcServices)), Effect.scoped),
);
