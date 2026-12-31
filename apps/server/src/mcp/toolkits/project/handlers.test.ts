// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, EventId, MessageId, ProjectId, RunId, ThreadId, GitRefName } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent, OrchestrationV2ThreadShell, OrchestrationV2LinkedSender, OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { LaunchFenceHeldError, type LaunchFenceHold } from "@t3tools/contracts/launchFence";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import * as LaunchFence from "../../../launchFence/LaunchFence.ts";
import { makeThread, threadCreatedEvent } from "../../../../testkit/PersistenceFixtures.ts";
import { createPendingAttachmentId, resolveAttachmentPath } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import { DriverBudgets } from "../../../chief/services.ts";
import * as Budgets from "../../../coordinator/DriverBudgets.ts";
import { SwitchSlot, unavailable } from "../../../coordinator/StopSwitch.ts";
import { CoordinatorThread } from "../../../orchestration-v2/IdleCompaction.ts";
import { type LaunchRecord, readLaunch } from "../../../coordinator/launchRecord.ts";
import * as LauncherTidying from "../../../coordinator/LauncherTidying.ts";
import * as HardRules from "../../../coordinator/HardRules.ts";
import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import { ThreadRoleSlot, type ThreadRole } from "../../../coordinator/ThreadRole.ts";
import { OrchestratorDispatchError } from "../../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../../../orchestration-v2/ProjectionStore.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { transportFailure } from "../../../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import * as UsageLedgerStore from "../../../usage/ledger/UsageLedgerStore.ts";
import { PersistenceSqlError } from "../../../persistence/Errors.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { recordDriverLaunch } from "./initiativeLaunch.ts";


const environmentId = EnvironmentId.make("environment");

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideThreadEnvMode?: "local" | "worktree";
  /** The environment's default model, for a project without its own, turned off in the model list. */
  readonly hiddenEnvironmentModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly realLaunch?: true;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  readonly fenceHold?: LaunchFenceHold;
  readonly coordinatorStopped?: string;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly callerRole?: ThreadRole;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly onDeleteProject?: (projectId: ProjectId) => void;
  readonly projectDeletionRole?: ThreadRole;
  readonly importThread?: ThreadImportService.ThreadImportService["Service"]["importThread"];
  /** The linked environment's thread a client call is made for. */
  readonly senderThread?: OrchestrationV2LinkedSender;
  readonly senderCoordinates?: boolean;
  readonly threadGroups?: boolean;
  /** Every command the handler dispatches. Without it, commands reach the real orchestrator. */
  readonly dispatched?: Array<OrchestrationV2ServerCommand>;
  /** The orchestrator refuses every command with this cause. */
  readonly dispatchRefusal?: string;
  /** Runs a real coordinator store on an in-memory database, or one that refuses every write. */
  readonly coordinatorStore?: true | "refusing";
  /** Every launch the handler tells launcher tidying about. */
  readonly tidied?: Array<{ readonly driverId: ThreadId; readonly record: LaunchRecord }>;
  /** Threads already on this machine besides the caller. */
  readonly otherThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly peerDrivers?: Readonly<Record<string, string>>;
  readonly peerProviderLookupFailure?: OrchestratorMcpFailure;
  /** Every call forwarded to a linked environment. Without it, forwarding is real. */
  readonly peerCalls?: Array<{
    readonly tool: string;
    readonly environmentId: EnvironmentId;
    readonly params: unknown;
  }>;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  const projectDefaultModel =
    input.overrideModel === undefined && input.hiddenEnvironmentModel === undefined
      ? modelSelection
      : null;
  const workspaceRoot = input.workspaceRoot ?? "/projects/client-target";

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-client-launch-",
    name: "mcp-project-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.hiddenEnvironmentModel === undefined
        ? {}
        : {
            defaultModelSelection: input.hiddenEnvironmentModel,
            providerModelPreferences: {
              [input.hiddenEnvironmentModel.instanceId]: {
                hiddenModels: [input.hiddenEnvironmentModel.model],
                modelOrder: [],
              },
            },
          }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined && input.overrideThreadEnvMode === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                ...(input.overrideModel === undefined
                  ? {}
                  : { defaultModelSelection: input.overrideModel }),
                ...(input.overrideThreadEnvMode === undefined
                  ? {}
                  : { defaultThreadEnvMode: input.overrideThreadEnvMode }),
              },
            },
          }),
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:client-target"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "client-target",
          workspaceRoot,
          defaultModelSelection: projectDefaultModel,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }),
  );
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBase));

  const layerWrappedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        ...(input.dispatched === undefined
          ? {}
          : {
              dispatch: (command) => {
                input.dispatched?.push(command);
                return input.dispatchRefusal === undefined
                  ? Effect.succeed({ sequence: input.dispatched?.length ?? 0, storedEvents: [] })
                  : Effect.fail(
                      new OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: input.dispatchRefusal,
                      }),
                    );
              },
            }),
        // A thread exists once a launch started it.
        getThreadShell: (threadId) => {
          if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
          const other = input.otherThreads?.find((candidate) => candidate.id === threadId);
          if (other !== undefined) return Effect.succeed(other);
          if (input.realLaunch) return real.getThreadShell(threadId);
          const launch = input.launched.find((candidate) => candidate.threadId === threadId);
          return Effect.succeed(
            launch === undefined
              ? null
              : {
                  ...liveThreadShell(launch.threadId!),
                  projectId: launch.projectId,
                  modelSelection: launch.modelSelection ?? modelSelection,
                  deletedAt: null,
                },
          );
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
        launch: (launch) => {
          input.launched.push(launch);
          if (input.coordinatorStopped !== undefined) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "coordinator-stopped",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: input.coordinatorStopped,
              }),
            );
          }
          if (input.fenceHold !== undefined) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new LaunchFenceHeldError({ hold: input.fenceHold }),
              }),
            );
          }
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          const launchedThreadId = launch.threadId ?? ThreadId.make("thread:launched");
          return Effect.succeed({
            threadId: launchedThreadId,
            projection: {
              ...idleThreadProjection({
                ...liveThreadShell(launchedThreadId, {
                  runtimeMode: launch.runtimeMode,
                  interactionMode: launch.interactionMode,
                }),
                projectId: launch.projectId,
                title: launch.title,
                modelSelection: launch.modelSelection ?? modelSelection,
              }),
<<<<<<< ours
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection ?? modelSelection,
              createdAt: DateTime.makeUnsafe(0),
            }),
||||||| base
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection ?? modelSelection,
            }),
=======
              runs:
                launch.initialMessage === undefined
                  ? []
                  : [
                      {
                        id: RunId.make(`run:${launchedThreadId}`),
                        threadId: launchedThreadId,
                        ordinal: 1,
                        providerInstanceId: modelSelection.instanceId,
                        modelSelection: launch.modelSelection ?? modelSelection,
                        providerThreadId: null,
                        userMessageId: launch.initialMessage.messageId!,
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "starting",
                        requestedAt: DateTime.makeUnsafe(0),
                        startedAt: null,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    ],
            },
>>>>>>> theirs
            resumed: false,
          });
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedProjects = Layer.effect(
    Project.ProjectService,
    Effect.map(Project.ProjectService, (real) =>
      Project.ProjectService.of({
        ...real,
        workspaceScanDirectory: Effect.succeed,
        ...(input.onDeleteProject === undefined
          ? {}
          : {
              delete: (deleteInput) =>
                Effect.sync(() => {
                  input.onDeleteProject!(deleteInput.projectId);
                }).pipe(Effect.andThen(real.delete(deleteInput))),
            }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedManagedFolders = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(input.isScratchProject?.(id) ?? false),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedImport =
    input.importThread === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadImportService.ThreadImportService,
          Effect.map(ThreadImportService.ThreadImportService, (real) =>
            ThreadImportService.ThreadImportService.of({
              ...real,
              importThread: input.importThread!,
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerWrappedForwarding =
    input.peerCalls === undefined
      ? Layer.empty
      : Layer.effect(
          PeerForwarding.PeerForwarding,
          Effect.map(PeerForwarding.PeerForwarding, (real) =>
            PeerForwarding.PeerForwarding.of({
              ...real,
              call: ((_scope, tool, environmentId, params) => {
                input.peerCalls?.push({ tool: tool.name, environmentId, params });
                if (tool.name === "orchestrator_capabilities")
                  return input.peerProviderLookupFailure === undefined
                    ? Effect.succeed({
                        providers: Object.entries(input.peerDrivers ?? {}).map(
                          ([providerInstanceId, driverKind]) => ({
                            providerInstanceId,
                            driverKind,
                          }),
                        ),
                      })
                    : Effect.fail(input.peerProviderLookupFailure);
                return Effect.succeed(
                  tool.name === "t3_thread_launch"
                    ? {
                        threadId: ThreadId.make("thread:remote-driver"),
                        projectId,
                        modelSelection:
                          (params as { modelSelection?: ModelSelection }).modelSelection ??
                          modelSelection,
                        runId: null,
                        status: null,
                      }
                    : { sequence: 1 },
                );
              }) as PeerForwarding.PeerForwarding["Service"]["call"],
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerCoordinatorStore = CoordinatorStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeServices.layer),
  );
  const layerLaunchRecords =
    input.coordinatorStore === undefined
      ? Layer.empty
      : input.coordinatorStore === true
        ? Budgets.layer.pipe(Layer.provideMerge(layerCoordinatorStore))
        : Layer.effect(
            CoordinatorStore.CoordinatorStore,
            Effect.map(CoordinatorStore.CoordinatorStore, (real) =>
              CoordinatorStore.CoordinatorStore.of({
                ...real,
                putFact: () =>
                  Effect.fail(
                    new PersistenceSqlError({ operation: "putFact", detail: "disk full" }),
                  ),
              }),
            ),
          ).pipe(Layer.provide(layerCoordinatorStore));

  const layerLaunchFence =
    input.fenceHold === undefined
      ? Layer.empty
      : Layer.succeed(LaunchFence.LaunchFence, {
          enforced: false,
          read: Effect.succeed(input.fenceHold),
        });

  const layerDependencies = Layer.mergeAll(
    layerSupport,
    input.coordinatorStore === undefined
      ? Layer.empty
      : UsageLedgerStore.layer.pipe(Layer.provide(layerSupport)),
    layerLaunchFence,
    ProviderRegistryMock.layer(input.providers ?? []),
    layerWrappedThreads,
    input.realLaunch ? Layer.empty : layerWrappedLaunch,
    layerWrappedProjects,
    layerWrappedManagedFolders,
    input.callerRole === undefined
      ? Layer.empty
      : Layer.succeed(ThreadRoleSlot, {
          current: (thread) =>
            Effect.succeed(
              thread.id === input.callerThread?.id ? (input.callerRole ?? null) : null,
            ),
        }),
    input.projectDeletionRole === undefined
      ? Layer.empty
      : HardRules.layerInstall.pipe(
          Layer.provide(
            Layer.succeed(ThreadRoleSlot, {
              current: () => Effect.succeed(input.projectDeletionRole ?? null),
            }),
          ),
          Layer.provideMerge(Layer.succeed(HardRules.HardRulesSlot, { current: null })),
          Layer.provide(layerSupport),
        ),
    layerWrappedImport,
    layerWrappedForwarding,
    layerLaunchRecords,
    Layer.succeed(CoordinatorThread, {
      read: Effect.succeed(input.coordinatorStopped ? (input.callerThread?.id ?? null) : null),
    }),
    Layer.succeed(SwitchSlot, {
      current: input.coordinatorStopped
        ? {
            ...unavailable,
            mayStart: Effect.succeed({ allowed: false as const, reason: input.coordinatorStopped }),
          }
        : unavailable,
    }),
    Layer.succeed(LauncherTidying.LauncherTidying, {
      launched: (driverId, record) =>
        Effect.sync(() => {
          input.tidied?.push({ driverId, record });
        }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
              ...(input.senderThread === undefined ? {} : { senderThread: input.senderThread }),
              ...(input.senderCoordinates === undefined
                ? {}
                : { senderCoordinates: input.senderCoordinates }),
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
      ...(input.threadGroups === undefined ? {} : { threadGroups: input.threadGroups }),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit
        .handle(name, params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(built));
    return { projectId, modelSelection, built, call };
  });
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { projectId, modelSelection, call } = yield* clientLaunchHarness({
              runtimeModeCeiling,
              defaultRuntimeMode,
              launched,
              ...(overrideModel === undefined ? {} : { overrideModel }),
              ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
              ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
            });
            const result = yield* call(
              "t3_thread_launch",
              targeted === false ? input : { ...input, projectId },
            );
            return { result: result.at(-1)?.result, launched, projectId, modelSelection };
          }),
        );
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

const callLaunch = Effect.fn("test.callLaunch")(function* (params: {
  readonly title?: string;
  readonly generateTitle?: boolean;
  readonly message?: string;
  readonly withUpload?: true;
}) {
  const { withUpload, ...input } = params;
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const { projectId, built, call } = yield* clientLaunchHarness({
    runtimeModeCeiling: "full-access",
    launched,
  });
  const result = yield* Effect.gen(function* () {
    const attachments =
      withUpload === undefined
        ? undefined
        : [
            {
              type: "file" as const,
              id: ChatAttachmentId.make(createPendingAttachmentId(".txt")),
              name: "crash.txt",
              mimeType: "text/plain",
              sizeBytes: 4,
            },
          ];
    if (attachments !== undefined) {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      const path = resolveAttachmentPath({ attachmentsDir, attachment: attachments[0]! });
      yield* fs.writeFileString(path!, "boom");
    }
    return yield* call("t3_thread_launch", {
      projectId,
      ...input,
      ...(attachments === undefined ? {} : { attachments }),
    });
  }).pipe(Effect.provideContext(built));
  return { result: result.at(-1)?.result, launched };
});

it.effect("a launch without a title turns title generation on, seeded from the message", () =>
  Effect.gen(function* () {
    for (const generateTitle of [undefined, false] as const) {
      const { launched } = yield* callLaunch({
        message: "\n  Fix the login bug  \nIt loops after sign-in.",
        ...(generateTitle === undefined ? {} : { generateTitle }),
      });
      expect(launched).toHaveLength(1);
      expect(launched[0]).toMatchObject({ title: "Fix the login bug", generateTitle: true });
      expect(launched[0]?.titleRenamed).toBeUndefined();
      expect(launched[0]?.initialMessage?.text).toBe(
        "\n  Fix the login bug  \nIt loops after sign-in.",
      );
    }

    const attachmentOnly = yield* callLaunch({ withUpload: true });
    expect(attachmentOnly.launched).toHaveLength(1);
    expect(attachmentOnly.launched[0]).toMatchObject({ title: "New thread", generateTitle: true });
    expect(attachmentOnly.launched[0]?.titleRenamed).toBeUndefined();
    expect(attachmentOnly.launched[0]?.initialMessage?.attachments).toHaveLength(1);
  }),
);

it.effect.each([
  { name: "nothing else", params: {} },
  { name: "a blank message", params: { message: " \n " } },
  { name: "generateTitle", params: { generateTitle: true } },
])("a launch with no title and $name is refused before anything launches", ({ params }) =>
  Effect.gen(function* () {
    const { result, launched } = yield* callLaunch(params);
    expect(result).toMatchObject({
      code: "invalid_request",
      message: "A title or a message is required.",
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect.each([
  {
    title: "(Merged #69, probes wait on Biruk) Surface touch panel — driver (Sonnet)",
    stored: "Surface touch panel",
  },
  { title: "(Blocked) Surface touch panel\nmore detail", stored: "Surface touch panel" },
  { title: "(Sonnet)", stored: "(Sonnet)" },
])("a launch stores the title $title as $stored", ({ title, stored }) =>
  Effect.gen(function* () {
    const { launched } = yield* callLaunch({ title, message: "Do it" });
    expect(launched[0]).toMatchObject({ title: stored, titleRenamed: true });
    expect(launched[0]?.generateTitle).toBeUndefined();
  }),
);

it.effect.each([
  [{ state: "closed" }, ""],
  [{ state: "stale" }, " The fence has expired but has not been released."],
  [
    { state: "unreadable", reason: "invalid JSON" },
    " The fence record cannot be read (invalid JSON).",
  ],
] as const)("reports a launch fence refusal to the MCP client (%j)", ([fenceHold, detail]) =>
  Effect.gen(function* () {
    const { projectId, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      fenceHold,
    });
    const result = yield* call("t3_thread_launch", {
      projectId,
      title: "Fix",
      message: "Fix the bug",
    });
    expect(result.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: `This account is paused for an update. Try again after the update finishes.${detail}`,
    });
  }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Pi offers no Auto; a mode a provider lacks would run as Supervised.
      const pi = ProviderInstanceId.make("pi");
      const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers: [
            {
              instanceId: pi,
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            },
          ],
        });
        const result = yield* call("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        });
        return { result: result.at(-1)?.result, launched };
      });

      const inherited = yield* launchPi();
      expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const requested = yield* launchPi("auto");
      expect(requested.result).toMatchObject({ code: "invalid_request" });
      expect(requested.launched).toHaveLength(0);

      const offered = yield* launchPi("approval-required");
      expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const url = "https://github.com/Acme/App/pull/42";
      for (const pullRequests of [false, true]) {
        const { projectId, modelSelection, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          pullRequests,
        });
        const launch = (reviewPullRequest: string) =>
          call("t3_thread_launch", {
            projectId,
            modelSelection,
            title: "Review",
            reviewPullRequest,
          });
        if (!pullRequests) {
          expect((yield* launch(url)).at(-1)?.result).toMatchObject({ code: "capability_denied" });
          continue;
        }
        expect(
          (yield* launch("https://github.com/Acme/App/issues/42")).at(-1)?.result,
        ).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(0);
        yield* launch(url);
        expect(launched[0]?.reviewPullRequest).toEqual({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url,
        });
      }
    }),
  ),
);

it.effect("a launch records the thread it was handed off from only for a linked environment", () =>
  Effect.gen(function* () {
    const handedOffFrom = {
      environmentId: EnvironmentId.make("environment:laptop"),
      threadId: ThreadId.make("thread:wrote-the-file"),
      title: "Wrote the file",
      file: "/home/me/.t3/handoffs/2026-12-07-auth.md",
    };
    const launchAs = Effect.fn("test.launchAs")(function* (linked: boolean) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked,
        launched,
      });
      yield* call("t3_thread_launch", {
        projectId,
        title: "Continue the auth work",
        message: "Continue.",
        handedOffFrom,
      });
      return launched;
    });

    const fromLink = yield* launchAs(true);
    expect(fromLink).toHaveLength(1);
    expect(fromLink[0]?.linkOrigin).toBeDefined();
    expect(fromLink[0]?.handedOffFrom).toEqual(handedOffFrom);

    const claimed = yield* launchAs(false);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.linkOrigin).toBeUndefined();
    expect(claimed[0]).not.toHaveProperty("handedOffFrom");
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(ThreadId.make("thread:bot"), {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot"),
          }),
          projectId: ProjectId.make("project:client-target"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          toolOverrides,
        },
      });
      yield* call("t3_thread_launch", { projectId, title: "Worker", modelSelection });

      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
    }),
  ),
);

const launcherGroup = { id: "launcher-group", name: "Launcher" };
const launcherThread: OrchestrationV2ThreadShell = {
  ...liveThreadShell(ThreadId.make("thread:launcher"), {
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: RunId.make("run:launcher"),
  }),
  projectId: ProjectId.make("project:client-target"),
  title: "Plan the work",
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  group: launcherGroup,
};

it.effect("a held launch from a thread that names no model is told the server is held", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const hold = { state: "stale" } as const;
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fenceHold: hold,
        callerThread: launcherThread,
      });
      const result = yield* call("t3_thread_launch", { projectId, title: "Worker" });

      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: new LaunchFenceHeldError({ hold }).message,
      });
      expect(launched).toHaveLength(0);
    }),
  ),
);

const initiativeGroup = { id: "init-rucode-small-fixes", name: "rucode-small-fixes" };

/** One launch through the tool, and the launch fact the coordinator store holds afterwards. */
const launchForInitiative = Effect.fn("test.launchForInitiative")(function* (
  harness: Omit<Parameters<typeof clientLaunchHarness>[0], "launched" | "runtimeModeCeiling"> & {
    readonly runtimeModeCeiling?: RuntimeMode;
  },
  given: Record<string, unknown>,
) {
  // Chief and a coordinator must say whose chat every launch is.
  const params =
    harness.callerRole === "chief" || harness.callerRole === "coordinator"
      ? { forPerson: false, ...given }
      : given;
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const { projectId, built, call } = yield* clientLaunchHarness({
    runtimeModeCeiling: "full-access",
    launched,
    dispatched,
    ...harness,
  });
  // A null limit leaves it out, which Chief and a coordinator may not do.
  const { driverBudgetUsd: limit, ...rest } = params;
  const startsWithLimit = harness.callerRole === "chief" || harness.callerRole === "coordinator";
  // One provide, so the handler and the read below share the in-memory store.
  return yield* Effect.gen(function* () {
    const output = yield* call("t3_thread_launch", {
      title: "Driver",
      message: "Run the part",
      projectId,
      ...(harness.callerThread === undefined
        ? {}
        : { modelSelection: harness.callerThread.modelSelection }),
      ...(limit === null || (limit === undefined && !startsWithLimit)
        ? {}
        : { driverBudgetUsd: Number(limit ?? 5) }),
      ...rest,
    } as Parameters<typeof call<"t3_thread_launch">>[1]).pipe(Effect.exit);
    const result =
      output._tag === "Success" ? (output.value.at(-1)?.result as Record<string, unknown>) : null;
    const threadId = launched[0]?.threadId;
    const store = yield* Effect.serviceOption(CoordinatorStore.CoordinatorStore);
    const fact =
      threadId === undefined || Option.isNone(store)
        ? null
        : yield* readLaunch(store.value, threadId);
    return { output, result, launched, dispatched, threadId, fact };
  }).pipe(Effect.provideContext(built));
});

it.effect(
  "a driver launched for an initiative is recorded and filed in the initiative's group, not its launcher's",
  () =>
    Effect.gen(function* () {
      const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
      const defaulted = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: true, coordinatorStore: true, tidied },
        { initiative: { initiativeId: "rucode-small-fixes", orchestratorSession: "dp-run-7" } },
      );
      expect(defaulted.result?.launchRecord).toEqual({
        initiativeId: "rucode-small-fixes",
        groupId: "init-rucode-small-fixes",
        launcherThreadId: "thread:launcher",
        orchestratorSession: "dp-run-7",
        providerInstance: "claudeAgent",
        recorded: true,
        filed: true,
        notDoneReason: null,
      });
      // Exactly one command: the launcher's spawn group is never joined or claimed.
      expect(defaulted.dispatched).toEqual([
        {
          type: "thread.group.set",
          commandId: `initiative-group:${defaulted.threadId}`,
          threadId: defaulted.threadId,
          group: initiativeGroup,
          expectedGroup: null,
        },
      ]);
      expect(defaulted.fact).toEqual({
        initiativeId: "rucode-small-fixes",
        launcherThreadId: "thread:launcher",
        orchestratorSession: "dp-run-7",
        providerInstance: "claudeAgent",
        // it.effect's test clock starts at the epoch.
        recordedAt: "1970-01-01T00:00:00.000Z",
      });
      expect(tidied).toEqual([{ driverId: defaulted.threadId, record: defaulted.fact }]);

      const named = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: true, coordinatorStore: true },
        {
          initiative: {
            initiativeId: "rucode-small-fixes",
            launcherThreadId: ThreadId.make("thread:planner"),
          },
        },
      );
      expect(named.result?.launchRecord).toMatchObject({
        launcherThreadId: "thread:planner",
        orchestratorSession: null,
      });
      expect(named.fact).toMatchObject({
        launcherThreadId: "thread:planner",
        orchestratorSession: null,
      });
    }),
);

it.effect("reports why the coordinator could not launch a driver and saves no launch record", () =>
  Effect.gen(function* () {
    const reason = "The coordinator reached its daily limit.";
    const refused = yield* launchForInitiative(
      { callerThread: launcherThread, coordinatorStore: true, coordinatorStopped: reason },
      { driverBudgetUsd: 12 },
    );
    expect(refused.result).toMatchObject({ code: "invalid_request", message: reason });
    expect(refused.fact).toBeNull();
  }),
);

it.effect("refuses a stopped coordinator before forwarding a linked launch", () =>
  Effect.gen(function* () {
    const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
    const reason = "This coordinator reached today's limit.";
    const refused = yield* launchForInitiative(
      { callerThread: launcherThread, peerCalls, coordinatorStopped: reason },
      { environmentId: EnvironmentId.make("environment:remote") },
    );
    expect(peerCalls).toEqual([]);
    expect(refused.result).toMatchObject({ code: "invalid_request", message: reason });
  }),
);

const expectedTime = "1970-01-01T02:00:00.000Z";

it.effect(
  "allows a driver with only a spending limit and refuses a negative limit before launching",
  () =>
    Effect.gen(function* () {
      const harness = { callerThread: launcherThread, coordinatorStore: true } as const;
      const free = yield* launchForInitiative(harness, { driverBudgetUsd: 0 });
      expect(free.fact).toMatchObject({ budgetUsd: 0 });
      expect(free.result?.launchRecord).toMatchObject({ budgetUsd: 0, recorded: true });
      expect(free.result).not.toHaveProperty("usualCost");
      const limited = yield* launchForInitiative(harness, { driverBudgetUsd: 12 });
      expect(limited.result?.usualCost).toContain("(0 of the 10 needed)");
      const refused = yield* launchForInitiative(harness, { driverBudgetUsd: -1 });
      expect(refused.launched).toHaveLength(0);
      expect(refused.result).toMatchObject({ reason: { _tag: "ToolParameterValidationError" } });
    }),
);

it("advertises the expected time and what setting it does", () => {
  expect(advertisedJsonSchema(ProjectToolkit.tools.t3_thread_launch).properties).toHaveProperty(
    "driverDoneBy",
    {
      type: "string",
      description: "Approved ETA (ISO with zone). Agent-only launcher sleeps till then.",
    },
  );
});

it.effect("retries a timed driver launch with one thread and the first time", () =>
  Effect.gen(function* () {
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      realLaunch: true,
      launched: [],
      callerThread: launcherThread,
      coordinatorStore: true,
    });
    const launch = (driverDoneBy: string) =>
      call("t3_thread_launch", {
        title: "Driver",
        projectId,
        clientRequestId: "driver-retry",
        driverBudgetUsd: driverDoneBy === expectedTime ? 12.5 : 50,
        modelSelection: launcherThread.modelSelection,
        driverDoneBy,
      });
    yield* Effect.gen(function* () {
      const first = (yield* launch(expectedTime)).at(-1)?.result;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = (yield* threads.getShellSnapshot({ projectId })).threads;
      expect(created.map(({ id }) => id)).toEqual([expect.any(String)]);
      const driverId = created[0]!.id;
      const record = {
        initiativeId: null,
        launcherThreadId: "thread:launcher",
        orchestratorSession: null,
        providerInstance: "claudeAgent",
        doneBy: expectedTime,
        budgetUsd: 12.5,
      };
      expect(first).toMatchObject({ threadId: driverId });
      expect(first).toHaveProperty("launchRecord", {
        ...record,
        groupId: null,
        recorded: true,
        filed: false,
        notDoneReason: null,
      });

      yield* TestClock.adjust("1 hour");
      const repeated = (yield* launch("1970-01-01T03:00:00.000Z")).at(-1)?.result;
      expect(repeated).toMatchObject({ threadId: driverId });
      expect(repeated).toHaveProperty("launchRecord", {
        ...record,
        groupId: null,
        recorded: true,
        filed: false,
        notDoneReason: "This call repeated an earlier launch, whose record stays as it was.",
      });
      const store = yield* CoordinatorStore.CoordinatorStore;
      const budgets = Option.getOrThrow(yield* Effect.serviceOption(DriverBudgets));
      expect(yield* budgets.planned(driverId)).toEqual({
        finishBy: expectedTime,
        highMinutes: 120,
        highUsd: 12.5,
      });
      expect(yield* readLaunch(store, driverId)).toEqual({
        ...record,
        recordedAt: "1970-01-01T00:00:00.000Z",
      });
      expect((yield* threads.getShellSnapshot({ projectId })).threads.map(({ id }) => id)).toEqual([
        driverId,
      ]);
    }).pipe(Effect.provideContext(built));
  }),
);

it.effect("does not call a later time passed when a launch without one is retried", () =>
  Effect.gen(function* () {
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      realLaunch: true,
      launched: [],
      callerThread: launcherThread,
      coordinatorStore: true,
    });
    const launch = (driverDoneBy: string) =>
      call("t3_thread_launch", {
        title: "Driver",
        projectId,
        clientRequestId: "driver-retry-later",
        modelSelection: launcherThread.modelSelection,
        driverDoneBy,
      });
    yield* Effect.gen(function* () {
      yield* launch("1970-01-01T00:00:00.000Z");
      yield* TestClock.adjust("1 hour");
      const repeated = (yield* launch(expectedTime)).at(-1)?.result;
      expect(repeated).toHaveProperty(
        "launchRecord.notDoneReason",
        "This call repeated an earlier launch, whose record stays as it was.",
      );
    }).pipe(Effect.provideContext(built));
  }),
);

it.effect.each([{ provider: "claudeAgent" }, { provider: "codex" }])(
  "a $provider driver for an approved plan records the time and joins the launcher's group",
  ({ provider }) =>
    Effect.gen(function* () {
      const driverDoneBy = "1970-01-01T00:00:00.001Z";
      const instanceId = ProviderInstanceId.make(provider);
      const modelSelection = {
        instanceId,
        model: provider === "codex" ? "gpt-5" : "claude-opus",
      };
      const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
      const launch = yield* launchForInitiative(
        {
          callerThread: { ...launcherThread, providerInstanceId: instanceId, modelSelection },
          threadGroups: true,
          coordinatorStore: true,
          tidied,
        },
        { driverDoneBy },
      );
      expect(launch.launched).toHaveLength(1);
      const recorded = {
        initiativeId: null,
        launcherThreadId: "thread:launcher",
        orchestratorSession: null,
        providerInstance: provider,
        doneBy: driverDoneBy,
      };
      expect(launch.result?.launchRecord).toEqual({
        ...recorded,
        groupId: null,
        recorded: true,
        filed: false,
        notDoneReason: null,
      });
      expect(launch.fact).toEqual({ ...recorded, recordedAt: "1970-01-01T00:00:00.000Z" });
      expect(tidied).toEqual([{ driverId: launch.threadId, record: launch.fact }]);
      expect(launch.dispatched).toEqual([
        {
          type: "thread.group.set",
          commandId: `spawn-group:child:${launch.threadId}`,
          threadId: launch.threadId,
          group: launcherGroup,
          expectedGroup: null,
        },
      ]);
    }),
);

it.effect.each(["1969-12-31T23:59:59.999Z", "1970-01-01T00:00:00.000Z"])(
  "starts a driver without an expected time when %s is no longer in the future",
  (driverDoneBy) =>
    Effect.gen(function* () {
      const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
      const launch = yield* launchForInitiative(
        { callerThread: launcherThread, coordinatorStore: true, tidied },
        { driverDoneBy },
      );
      expect(launch.launched).toHaveLength(1);
      const recorded = {
        initiativeId: null,
        launcherThreadId: "thread:launcher",
        orchestratorSession: null,
        providerInstance: "claudeAgent",
      };
      expect(launch.result?.launchRecord).toEqual({
        ...recorded,
        groupId: null,
        recorded: true,
        filed: false,
        notDoneReason:
          "The time given has passed, so the launching thread sleeps until this thread has been quiet for a day.",
      });
      expect(launch.fact).toEqual({ ...recorded, recordedAt: "1970-01-01T00:00:00.000Z" });
      expect(tidied).toEqual([{ driverId: launch.threadId, record: launch.fact }]);
    }),
);

it.effect.each([
  { name: "a non-string", driverDoneBy: 7 },
  { name: "an unparseable string", driverDoneBy: "this afternoon" },
  { name: "a date without a time", driverDoneBy: "2026-12-30" },
  { name: "a time without a zone", driverDoneBy: "2026-12-30T12:00:00" },
  { name: "a time on an impossible date", driverDoneBy: "2026-02-30T12:00:00Z" },
])("rejects $name as an expected time before launch", ({ driverDoneBy }) =>
  Effect.gen(function* () {
    const refused = yield* launchForInitiative(
      { callerThread: launcherThread, coordinatorStore: true },
      { driverDoneBy },
    );
    expect(refused.result).toMatchObject({
      _tag: "AiError",
      reason: {
        _tag: "ToolParameterValidationError",
        toolName: "t3_thread_launch",
        description: expect.stringContaining('["driverDoneBy"]'),
      },
    });
    expect(refused.launched).toEqual([]);
    expect(refused.dispatched).toEqual([]);
  }),
);

it.effect("a timed launch starts even when the coordinator store cannot write the record", () =>
  Effect.gen(function* () {
    const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, coordinatorStore: "refusing", tidied },
      { driverDoneBy: expectedTime },
    );
    expect(launch.launched).toHaveLength(1);
    expect(launch.result?.threadId).toBe(launch.threadId);
    expect(launch.result?.launchRecord).toEqual({
      initiativeId: null,
      groupId: null,
      launcherThreadId: "thread:launcher",
      orchestratorSession: null,
      providerInstance: "claudeAgent",
      doneBy: expectedTime,
      recorded: false,
      filed: false,
      notDoneReason: "The launch was not recorded: SQL error in putFact: disk full",
    });
    expect(launch.fact).toBeNull();
    expect(tidied).toEqual([]);
  }),
);

it.effect("a retried initiative launch leaves the thread's group alone and says so", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      dispatched,
      callerThread: launcherThread,
      threadGroups: true,
      coordinatorStore: true,
    });
    const launch = call("t3_thread_launch", {
      title: "Driver",
      message: "Run the part",
      projectId,
      clientRequestId: "driver-1",
      initiative: { initiativeId: "rucode-small-fixes" },
      modelSelection: launcherThread.modelSelection,
    });
    const [first, retried] = yield* Effect.all([launch, launch]).pipe(Effect.provideContext(built));
    expect(first.at(-1)?.result).toMatchObject({
      launchRecord: { filed: true, recorded: true, notDoneReason: null },
    });
    expect(retried.at(-1)?.result).toMatchObject({
      launchRecord: {
        filed: false,
        recorded: true,
        notDoneReason:
          "This call repeated an earlier launch, which leaves the thread's group as it is, and the thread is not in group init-rucode-small-fixes.",
      },
    });
    expect(dispatched.map((command) => command.commandId)).toEqual([
      `initiative-group:${launched[0]?.threadId}`,
    ]);
  }),
);

it.effect("a repeated initiative launch keeps the time of the first", () =>
  Effect.gen(function* () {
    const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      dispatched: [],
      callerThread: launcherThread,
      threadGroups: true,
      coordinatorStore: true,
      tidied,
    });
    const launch = call("t3_thread_launch", {
      title: "Driver",
      message: "Run the part",
      projectId,
      clientRequestId: "driver-1",
      initiative: { initiativeId: "rucode-small-fixes" },
      modelSelection: launcherThread.modelSelection,
    });
    yield* Effect.gen(function* () {
      yield* launch;
      yield* TestClock.adjust("1 hour");
      yield* launch;
      const driverId = tidied[0]!.driverId;
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect((yield* readLaunch(store, driverId))?.recordedAt).toBe("1970-01-01T00:00:00.000Z");
      expect(tidied.map(({ record }) => record.recordedAt)).toEqual([
        "1970-01-01T00:00:00.000Z",
        "1970-01-01T00:00:00.000Z",
      ]);
    }).pipe(Effect.provideContext(built));
  }),
);

// A repeat overlapping the first call can write before it, so both have to agree on the time.
it.effect.each([
  { call: "the launching call", fresh: true },
  { call: "a repeat backfilling a missing record", fresh: false },
])("$call dates the launch record from the thread's start", ({ fresh }) =>
  Effect.gen(function* () {
    const driverId = ThreadId.make("driver-unrecorded");
    yield* recordDriverLaunch({
      scope: { threadGroups: false } as McpInvocationContext.McpInvocationScope,
      threads: {} as ThreadManagement.ThreadManagementService["Service"],
      thread: {
        id: driverId,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        group: null,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      },
      initiative: { initiativeId: "rucode-small-fixes" },
      launcherThreadId: null,
      fresh,
    });
    const store = yield* CoordinatorStore.CoordinatorStore;
    expect((yield* readLaunch(store, driverId))?.recordedAt).toBe("2026-01-01T00:00:00.000Z");
  }).pipe(
    Effect.provide(CoordinatorStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("a repeated initiative launch keeps the first launcher and initiative", () =>
  Effect.gen(function* () {
    const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      dispatched: [],
      callerThread: launcherThread,
      threadGroups: true,
      coordinatorStore: true,
      tidied,
    });
    const launch = (initiative: { initiativeId: string; launcherThreadId?: ThreadId }) =>
      call("t3_thread_launch", {
        title: "Driver",
        message: "Run the part",
        projectId,
        clientRequestId: "driver-1",
        initiative,
        modelSelection: launcherThread.modelSelection,
      });
    yield* Effect.gen(function* () {
      yield* launch({ initiativeId: "rucode-small-fixes" });
      const repeated = yield* launch({
        initiativeId: "other-initiative",
        launcherThreadId: ThreadId.make("thread:planner"),
      });
      expect(repeated.at(-1)?.result).toMatchObject({
        launchRecord: {
          initiativeId: "rucode-small-fixes",
          groupId: "init-rucode-small-fixes",
          launcherThreadId: "thread:launcher",
          recorded: true,
          notDoneReason: expect.stringContaining("whose record stays as it was"),
        },
      });
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect(yield* readLaunch(store, tidied[0]!.driverId)).toMatchObject({
        initiativeId: "rucode-small-fixes",
        launcherThreadId: "thread:launcher",
      });
      expect(tidied.map(({ record }) => record.launcherThreadId)).toEqual([
        "thread:launcher",
        "thread:launcher",
      ]);
    }).pipe(Effect.provideContext(built));
  }),
);

it.effect(
  "a launch without an initiative returns no launch record, joins its launcher's group, and records nothing",
  () =>
    Effect.gen(function* () {
      const plain = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: true, coordinatorStore: true },
        {},
      );
      expect(plain.result).not.toHaveProperty("launchRecord");
      expect(plain.dispatched).toEqual([
        {
          type: "thread.group.set",
          commandId: `spawn-group:child:${plain.threadId}`,
          threadId: plain.threadId,
          group: launcherGroup,
          expectedGroup: null,
        },
      ]);
      expect(plain.fact).toBeNull();
    }),
);

it.effect(
  "a driver still launches and says it was not filed when thread groups are off or the group is refused",
  () =>
    Effect.gen(function* () {
      const groupsOff = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: false, coordinatorStore: true },
        { initiative: { initiativeId: "rucode-small-fixes" } },
      );
      expect(groupsOff.launched).toHaveLength(1);
      expect(groupsOff.dispatched).toEqual([]);
      expect(groupsOff.result).toMatchObject({ threadId: groupsOff.threadId });
      expect(groupsOff.result?.launchRecord).toMatchObject({
        recorded: true,
        filed: false,
        notDoneReason:
          "Thread groups is off on this machine, so the thread was not put in group init-rucode-small-fixes.",
      });
      expect(groupsOff.fact).toMatchObject({ initiativeId: "rucode-small-fixes" });

      const refused = yield* launchForInitiative(
        {
          callerThread: launcherThread,
          threadGroups: true,
          coordinatorStore: true,
          dispatchRefusal: "The thread group changed. Review its membership and try again.",
        },
        { initiative: { initiativeId: "rucode-small-fixes" } },
      );
      expect(refused.launched).toHaveLength(1);
      expect(refused.dispatched.map((command) => command.commandId)).toEqual([
        `initiative-group:${refused.threadId}`,
      ]);
      expect(refused.result?.launchRecord).toMatchObject({
        recorded: true,
        filed: false,
        notDoneReason:
          "The thread was not put in group init-rucode-small-fixes: The thread group changed. Review its membership and try again.",
      });
    }),
);

it.effect(
  "a driver still launches and says it was not recorded when the coordinator store is absent",
  () =>
    Effect.gen(function* () {
      const unrecorded = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: true },
        { initiative: { initiativeId: "rucode-small-fixes" } },
      );
      expect(unrecorded.launched).toHaveLength(1);
      expect(unrecorded.result?.launchRecord).toEqual({
        initiativeId: "rucode-small-fixes",
        groupId: "init-rucode-small-fixes",
        launcherThreadId: "thread:launcher",
        orchestratorSession: null,
        providerInstance: "claudeAgent",
        recorded: false,
        filed: true,
        notDoneReason:
          "The coordinator store is not running on this machine, so the launch was not recorded.",
      });

      const neither = yield* launchForInitiative(
        { callerThread: launcherThread },
        { initiative: { initiativeId: "rucode-small-fixes" } },
      );
      expect(neither.result?.launchRecord).toMatchObject({
        recorded: false,
        filed: false,
        notDoneReason:
          "Thread groups is off on this machine, so the thread was not put in group init-rucode-small-fixes. The coordinator store is not running on this machine, so the launch was not recorded.",
      });
    }),
);

it.effect.each([
  { caller: "client", senderThread: undefined, launcherThreadId: null },
  {
    caller: "linked client sending for a thread",
    senderThread: {
      environmentId: EnvironmentId.make("environment:origin"),
      threadId: ThreadId.make("thread:origin-planner"),
      title: "Plan",
    },
    launcherThreadId: "thread:origin-planner",
  },
])(
  "a $caller's initiative launch with no launcher names $launcherThreadId",
  ({ senderThread, launcherThreadId }) =>
    Effect.gen(function* () {
      const launch = yield* launchForInitiative(
        {
          coordinatorStore: true,
          threadGroups: true,
          ...(senderThread === undefined ? {} : { linked: true, senderThread }),
        },
        { initiative: { initiativeId: "rucode-small-fixes" } },
      );
      expect(launch.result?.launchRecord).toMatchObject({ launcherThreadId, recorded: true });
      expect(launch.fact).toMatchObject({ launcherThreadId });
    }),
);

const unrelatedThread = {
  ...launcherThread,
  id: ThreadId.make("thread:unrelated"),
  activeRunId: null,
} as OrchestrationV2ThreadShell;
const restrictedLink = {
  linked: true,
  runtimeModeCeiling: "auto-accept-edits",
  threadGroups: true,
  coordinatorStore: true,
} as const;

it.effect.each([
  {
    case: "a linked client below the thread's mode",
    harness: { ...restrictedLink, otherThreads: [unrelatedThread] },
  },
  {
    case: "a linked client that did not start the thread",
    harness: {
      ...restrictedLink,
      otherThreads: [{ ...unrelatedThread, runtimeMode: "auto-accept-edits" as const }],
    },
  },
  {
    case: "a thread in a lower mode",
    harness: {
      callerThread: { ...launcherThread, runtimeMode: "auto-accept-edits" as const },
      threadGroups: true,
      coordinatorStore: true as const,
      otherThreads: [unrelatedThread],
    },
  },
])("refuses a launcher $case may not change, and launches nothing", ({ harness }) =>
  Effect.gen(function* () {
    const refused = yield* launchForInitiative(harness, {
      initiative: { initiativeId: "rucode", launcherThreadId: unrelatedThread.id },
    });
    expect(refused.launched).toEqual([]);
    expect(refused.dispatched).toEqual([]);
    expect(refused.result).toMatchObject({
      code: expect.stringMatching(/^(capability_denied|runtime_mode_escalation_denied)$/),
    });
  }),
);

it.effect("records a launcher the caller may change", () =>
  Effect.gen(function* () {
    const allowed = yield* launchForInitiative(
      {
        callerThread: launcherThread,
        threadGroups: true,
        coordinatorStore: true,
        otherThreads: [unrelatedThread],
      },
      { initiative: { initiativeId: "rucode", launcherThreadId: unrelatedThread.id } },
    );
    expect(allowed.fact).toMatchObject({ launcherThreadId: unrelatedThread.id });
  }),
);

it.effect(
  "a timed initiative driver names the selected launcher and keeps its initiative group",
  () =>
    Effect.gen(function* () {
      const launch = yield* launchForInitiative(
        {
          callerThread: launcherThread,
          threadGroups: true,
          coordinatorStore: true,
          otherThreads: [{ ...unrelatedThread, title: "Review the plan" }],
        },
        {
          driverDoneBy: "1970-01-01T03:00:00+01:00",
          initiative: { initiativeId: "rucode-small-fixes", launcherThreadId: unrelatedThread.id },
        },
      );
      expect(launch.launched[0]?.launchedFrom).toEqual({ threadId: "thread:launcher" });
      const recorded = {
        initiativeId: "rucode-small-fixes",
        launcherThreadId: "thread:unrelated",
        orchestratorSession: null,
        providerInstance: "claudeAgent",
        doneBy: "1970-01-01T03:00:00+01:00",
      };
      expect(launch.result?.launchRecord).toEqual({
        ...recorded,
        groupId: "init-rucode-small-fixes",
        recorded: true,
        filed: true,
        notDoneReason: null,
      });
      expect(launch.fact).toEqual({ ...recorded, recordedAt: "1970-01-01T00:00:00.000Z" });
      expect(launch.dispatched).toEqual([
        {
          type: "thread.group.set",
          commandId: `initiative-group:${launch.threadId}`,
          threadId: launch.threadId,
          group: initiativeGroup,
          expectedGroup: null,
        },
      ]);
    }),
);

it.effect("a timed driver refuses a named launcher that the caller may not change", () =>
  Effect.gen(function* () {
    const launch = yield* launchForInitiative(
      {
        callerThread: { ...launcherThread, runtimeMode: "auto-accept-edits" },
        coordinatorStore: true,
        otherThreads: [unrelatedThread],
      },
      {
        driverDoneBy: expectedTime,
        initiative: { initiativeId: "rucode", launcherThreadId: unrelatedThread.id },
      },
    );
    expect(launch.result).toMatchObject({
      code: "runtime_mode_escalation_denied",
      message: expect.stringContaining(
        'Thread "thread:unrelated" runs in full-access/default, above this caller\'s auto-accept-edits/default limit.',
      ),
    });
    expect(launch.launched).toEqual([]);
    expect(launch.dispatched).toEqual([]);
  }),
);

it.effect(
  "a timed launch from a linked machine names the remote planner, which will not sleep here",
  () =>
    Effect.gen(function* () {
      const senderThread = {
        environmentId: EnvironmentId.make("environment:origin"),
        threadId: ThreadId.make("thread:origin-planner"),
        title: "Remote plan",
      };
      const launch = yield* launchForInitiative(
        { linked: true, senderThread, threadGroups: true, coordinatorStore: true },
        { driverDoneBy: expectedTime },
      );
      expect(launch.launched).toHaveLength(1);
      expect(launch.result?.launchRecord).toEqual({
        initiativeId: null,
        groupId: null,
        launcherThreadId: "thread:origin-planner",
        orchestratorSession: null,
        providerInstance: "claudeAgent",
        doneBy: expectedTime,
        recorded: true,
        filed: false,
        notDoneReason: "The launching thread is not on this machine, so it will not sleep.",
      });
      expect(launch.dispatched).toEqual([]);
    }),
);

it.effect("marks a thread launched by a linked machine's coordinator", () =>
  Effect.gen(function* () {
    const senderThread = {
      environmentId: EnvironmentId.make("environment:origin"),
      threadId: ThreadId.make("thread:origin-coordinator"),
      title: "Coordinator",
    };
    const from = (senderCoordinates: boolean) =>
      Effect.map(
        launchForInitiative({ linked: true, senderThread, senderCoordinates }, {}),
        (launch) => launch.launched[0]?.launchedFrom,
      );
    expect(yield* from(true)).toEqual({ ...senderThread, coordinates: true });
    expect(yield* from(false)).toEqual(senderThread);
  }),
);

it.effect("a timed launch explains when the named launcher is missing", () =>
  Effect.gen(function* () {
    const launcherThreadId = ThreadId.make("thread:missing-planner");
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, threadGroups: true, coordinatorStore: true },
      {
        driverDoneBy: expectedTime,
        initiative: { initiativeId: "rucode-small-fixes", launcherThreadId },
      },
    );
    expect(launch.result?.launchRecord).toMatchObject({
      launcherThreadId,
      doneBy: expectedTime,
      recorded: true,
      notDoneReason: "The launching thread is not on this machine, so it will not sleep.",
    });
  }),
);

it.effect("drops a linked sender's id that names a thread here it may not change", () =>
  Effect.gen(function* () {
    const launch = yield* launchForInitiative(
      {
        ...restrictedLink,
        otherThreads: [unrelatedThread],
        senderThread: {
          environmentId: EnvironmentId.make("environment:origin"),
          threadId: unrelatedThread.id,
          title: "Plan",
        },
      },
      { initiative: { initiativeId: "rucode" } },
    );
    expect(launch.launched).toHaveLength(1);
    expect(launch.fact).toMatchObject({ launcherThreadId: null });
  }),
);

it.effect("logs why a launch was neither filed nor recorded", () =>
  Effect.gen(function* () {
    const warnings: Array<string> = [];
    const tidied: NonNullable<Parameters<typeof clientLaunchHarness>[0]["tidied"]> = [];
    const launch = yield* launchForInitiative(
      {
        tidied,
        callerThread: launcherThread,
        threadGroups: true,
        coordinatorStore: "refusing",
        dispatchRefusal: "The thread group changed.",
      },
      { initiative: { initiativeId: "rucode" } },
    ).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make((entry) => {
              if (entry.logLevel === "Warn") warnings.push(Logger.formatLogFmt.log(entry));
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    expect(launch.result?.launchRecord).toMatchObject({ recorded: false, filed: false });
    expect(tidied).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining("The thread group changed."),
      expect.stringContaining("disk full"),
    ]);
    for (const warning of warnings) {
      expect(warning).toContain(String(launch.threadId));
      expect(warning).toContain("rucode");
    }
  }),
);

it.effect.each([
  { name: "an uppercase initiative id", initiative: { initiativeId: "RuCode" } },
  { name: "an initiative id with a leading dash", initiative: { initiativeId: "-rucode" } },
  { name: "an initiative id with an underscore", initiative: { initiativeId: "ru_code" } },
  { name: "an empty initiative id", initiative: { initiativeId: "" } },
  { name: "a 60-character initiative id", initiative: { initiativeId: "a".repeat(60) } },
  {
    name: "an empty orchestrator session",
    initiative: { initiativeId: "rucode", orchestratorSession: "" },
  },
  {
    name: "a 201-character orchestrator session",
    initiative: { initiativeId: "rucode", orchestratorSession: "s".repeat(201) },
  },
])("refuses $name and launches nothing", ({ initiative }) =>
  Effect.gen(function* () {
    const refused = yield* launchForInitiative(
      { callerThread: launcherThread, threadGroups: true, coordinatorStore: true },
      { initiative },
    );
    expect(refused.result).toMatchObject({
      _tag: "AiError",
      reason: {
        _tag: "ToolParameterValidationError",
        toolName: "t3_thread_launch",
        description: expect.stringContaining('["initiative"]'),
      },
    });
    expect(refused.launched).toEqual([]);
    expect(refused.dispatched).toEqual([]);
  }),
);

it.effect("accepts the longest initiative id and session the contract allows", () =>
  Effect.gen(function* () {
    const longest = yield* launchForInitiative(
      { callerThread: launcherThread, threadGroups: true, coordinatorStore: true },
      { initiative: { initiativeId: `a${"-".repeat(58)}`, orchestratorSession: "s".repeat(200) } },
    );
    expect(longest.launched).toHaveLength(1);
    expect(longest.result?.launchRecord).toMatchObject({
      groupId: `init-a${"-".repeat(58)}`,
      recorded: true,
      filed: true,
    });
  }),
);

it.effect.each([
  { case: "with an initiative", initiative: { initiativeId: "rucode-small-fixes" }, joins: false },
  { case: "without an initiative", initiative: undefined, joins: true },
])(
  "a launch forwarded to a linked environment $case carries it there and joins the launcher's group only without one",
  ({ initiative, joins }) =>
    Effect.gen(function* () {
      const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
      const remote = EnvironmentId.make("environment:remote");
      const forwarded = yield* launchForInitiative(
        { callerThread: launcherThread, threadGroups: true, peerCalls },
        { environmentId: remote, ...(initiative === undefined ? {} : { initiative }) },
      );
      expect(forwarded.result).toMatchObject({ threadId: "thread:remote-driver" });
      expect(peerCalls[0]).toMatchObject({ tool: "t3_thread_launch", environmentId: remote });
      if (initiative === undefined) expect(peerCalls[0]?.params).not.toHaveProperty("initiative");
      else expect(peerCalls[0]?.params).toMatchObject({ initiative });
      expect(peerCalls.slice(1)).toEqual(
        joins
          ? [
              {
                tool: "t3_thread_group",
                environmentId: remote,
                params: {
                  threadId: "thread:remote-driver",
                  action: "group",
                  group: launcherGroup,
                },
              },
            ]
          : [],
      );
      expect(forwarded.launched).toEqual([]);
    }),
);

const launchWorkProviders: ReadonlyArray<ServerProvider> = ["claudeAgent", "codex"].map(
  (driver) => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00Z",
    models:
      driver === "codex"
        ? [{ slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null }]
        : ["opus", "sonnet"].map((family) => ({
            slug: `claude-${family}-test`,
            name: family,
            aliases: [family],
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: ["high", "xhigh", "max"].map((id) => ({ id, label: id })),
                },
              ],
            },
          })),
    slashCommands: [],
    skills: [],
  }),
);

const workModel = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-test",
};
const agreedPlanSuffix =
  "This chat carries out an agreed plan. If something the plan does not settle needs deciding, stop that part and send it back with coordinator_report_status as a question.";
const missingWork =
  "Say what this chat does: work is agreed-plan when it only carries out a plan the person agreed, analysis-or-decision when it analyses or decides.";
const missingLimit =
  "Set driverBudgetUsd: every chat you start needs a spending limit that counts its helpers.";
const missingModel =
  'Pass modelSelection. This thread\'s own is {"instanceId":"claudeAgent","model":"claude-opus"}. No thread was created.';

it.effect.each(["chief", "coordinator"] as const)(
  "a %s must classify a Claude launch and give it a spending limit",
  (callerRole) =>
    Effect.gen(function* () {
      for (const [params, message] of [
        [{ modelSelection: workModel }, missingWork],
        [{ work: "agreed-plan", driverBudgetUsd: null }, missingLimit],
      ] as const) {
        const refused = yield* launchForInitiative(
          { callerThread: launcherThread, callerRole, providers: launchWorkProviders },
          params,
        );
        expect(refused.result).toMatchObject({ code: "invalid_request", message });
        expect(refused.launched).toEqual([]);
      }
    }),
);

<<<<<<< ours
it.effect(
  "an agreed-plan Claude launch caps effort, adds the first-message instruction and replays",
  () =>
||||||| base
it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
=======
it.effect("a launch refusing a sent attachment says how to prepare a fresh upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        modelSelection,
        title: "Reuse",
        message: "Look at this",
        attachments: [
          {
            type: "image",
            id: "thread-source-c4d0134a-3f9e-4384-bcc1-74a09c5eadc7",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 68,
          },
        ],
      });

      expect(launched).toHaveLength(0);
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_attachment_prepare_upload"),
      });
    }),
  ),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
>>>>>>> theirs
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        callerThread: launcherThread,
        callerRole: "chief",
        providers: launchWorkProviders,
        launched,
      });
      const request = {
        title: "Update the report",
        message: "Apply the agreed edit.",
        clientRequestId: "agreed-edit",
        forPerson: false,
      };
      const result = yield* call("t3_thread_launch", {
        ...request,
        modelSelection: { ...workModel, options: [{ id: "effort", value: "max" }] },
        work: "agreed-plan",
        driverBudgetUsd: 5,
      });
      const expectedModel = {
        instanceId: workModel.instanceId,
        model: "claude-sonnet-test",
        options: [{ id: "effort", value: "xhigh" }],
      };
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: expectedModel,
        modelReason: "Used claude-sonnet-test to carry out an agreed plan.",
      });
      expect(launched[0]?.initialMessage?.text).toBe(
        `Apply the agreed edit.\n\n${agreedPlanSuffix}`,
      );
      const replay = yield* call("t3_thread_launch", request);
      expect(replay.at(-1)?.result).toMatchObject({
        threadId: launched[0]?.threadId,
        modelSelection: expectedModel,
      });
      expect(launched[1]).toMatchObject({
        commandId: launched[0]?.commandId,
        initialMessage: { text: request.message },
      });
    }),
);

it.effect.each([
  {
    case: "analysis",
    role: "coordinator",
    selection: {
      ...workModel,
      model: "claude-sonnet-test",
      options: [{ id: "effort", value: "high" }],
    },
    work: "analysis-or-decision",
    quote: undefined,
    expectedModel: "claude-opus-test",
    reason: "Used claude-opus-test for analysis or a decision.",
  },
  {
    case: "a quoted choice",
    role: "chief",
    selection: workModel,
    work: "agreed-plan",
    quote: "Use Opus for this edit.",
    expectedModel: "claude-opus-test",
    reason: "Used claude-opus-test because the caller quoted the person's model choice.",
  },
  {
    case: "a Codex selection",
    role: "chief",
    selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    work: "analysis-or-decision",
    quote: "Use this model.",
    expectedModel: "gpt-5.4",
    reason: undefined,
  },
  {
    case: "an ordinary caller",
    role: "own-chat",
    selection: workModel,
    work: undefined,
    quote: undefined,
    expectedModel: "claude-opus-test",
    reason: undefined,
  },
] as const)("applies the launch model rule for $case", (entry) =>
  Effect.gen(function* () {
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, callerRole: entry.role, providers: launchWorkProviders },
      {
        modelSelection: entry.selection,
        ...(entry.work === undefined ? {} : { work: entry.work }),
        ...(entry.quote === undefined ? {} : { modelFromPerson: entry.quote }),
      },
    );
    expect(launch.result).toMatchObject({ modelSelection: { model: entry.expectedModel } });
    expect(launch.launched[0]?.modelSelection).toEqual({
      ...entry.selection,
      model: entry.expectedModel,
    });
    expect(launch.result?.modelReason).toBe(entry.reason);
    expect(launch.result?.modelFromPerson).toBe(
      entry.case === "a quoted choice" ? entry.quote : undefined,
    );
    expect(launch.launched[0]?.initialMessage?.text).toBe(
      entry.case === "a quoted choice" ? `Run the part\n\n${agreedPlanSuffix}` : "Run the part",
    );
  }),
);

it.effect("a classified launch cannot use a Claude family the account does not advertise", () =>
  Effect.gen(function* () {
    const providers = launchWorkProviders.map((provider) =>
      provider.driver === "claudeAgent"
        ? { ...provider, models: provider.models.filter(({ slug }) => slug === "claude-opus-test") }
        : provider,
    );
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, callerRole: "chief", providers },
      { modelSelection: workModel, work: "agreed-plan" },
    );
    expect(launch.result).toMatchObject({
      code: "model_unavailable",
      message: expect.stringMatching(
        /^Model claude-sonnet-.* is not advertised by provider claudeAgent\./,
      ),
    });
    expect(launch.launched).toEqual([]);
  }),
);

it.effect(
  "Chief chooses a linked Claude launch's family before sending it and strips the new inputs",
  () =>
    Effect.gen(function* () {
      const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
      const remote = EnvironmentId.make("environment:linked");
      const launch = yield* launchForInitiative(
        { callerThread: launcherThread, callerRole: "chief", peerCalls },
        { environmentId: remote, modelSelection: workModel, work: "agreed-plan" },
      );
      expect(peerCalls).toHaveLength(1);
      expect(peerCalls[0]).toMatchObject({
        tool: "t3_thread_launch",
        environmentId: remote,
        params: {
          modelSelection: { ...workModel, model: "sonnet" },
          message: `Run the part\n\n${agreedPlanSuffix}`,
        },
      });
<<<<<<< ours
      expect(peerCalls[0]?.params).not.toHaveProperty("work");
      expect(peerCalls[0]?.params).not.toHaveProperty("modelFromPerson");
      expect(launch.result).toMatchObject({
        modelReason: "Used sonnet to carry out an agreed plan.",
||||||| base
      yield* call("t3_thread_launch", { projectId, title: "Worker", modelSelection });
=======
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Worker",
        modelSelection,
        message: "Fix the bug",
>>>>>>> theirs
      });

<<<<<<< ours
      const quoted = yield* launchForInitiative(
        { callerThread: launcherThread, callerRole: "chief", peerCalls },
        { environmentId: remote, modelSelection: workModel, modelFromPerson: "Use Opus." },
      );
      expect(peerCalls).toHaveLength(2);
      expect(peerCalls[1]?.params).toMatchObject({
        modelSelection: workModel,
        message: "Run the part",
      });
      expect(peerCalls[1]?.params).not.toHaveProperty("modelFromPerson");
      expect(quoted.result).toMatchObject({ modelFromPerson: "Use Opus." });
||||||| base
      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
=======
      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
      // T3 can wake a thread, so only callers outside one are told to wait.
      expect(result.at(-1)?.result).toMatchObject({ runId: expect.any(String) });
      expect(result.at(-1)?.result).not.toHaveProperty("next");
>>>>>>> theirs
    }),
);

it.effect.each([
  { role: "chief", pinned: false, selection: undefined, refusal: missingModel },
  { role: "coordinator", pinned: false, selection: workModel, refusal: missingWork },
  { role: "coordinator", pinned: false, selection: undefined, refusal: missingModel },
  { role: "coordinator", pinned: false, selection: workModel, limit: null, refusal: missingLimit },
  { role: "coordinator", pinned: true, selection: undefined, refusal: "pinned" },
  { role: "coordinator", pinned: true, selection: workModel, refusal: "pinned" },
  { role: "own-chat", pinned: false, selection: undefined, limit: null, refusal: undefined },
] as const)(
  "checks a linked launch from $role, pinned $pinned, selection $selection",
  ({ role, pinned, selection, refusal, ...entry }) =>
    Effect.gen(function* () {
      const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
      const remote = EnvironmentId.make("environment:linked");
      const callerThread = pinned
        ? {
            ...launcherThread,
            accountChoice: {
              _tag: "pinned" as const,
              accountKey: AccountKey.make("account:fixture"),
            },
          }
        : launcherThread;
      const { call, projectId } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        callerThread,
        callerRole: role,
        peerCalls,
        launched: [],
      });
      const result = (yield* call("t3_thread_launch", {
        title: "Update the report",
        projectId,
        environmentId: remote,
        ...(selection === undefined ? {} : { modelSelection: selection }),
        ...(role === "own-chat" ? {} : { forPerson: false }),
        ...("limit" in entry ? {} : { driverBudgetUsd: 5 }),
      })).at(-1)?.result;
      if (refusal === undefined) {
        expect(result).toMatchObject({ threadId: "thread:remote-driver" });
        expect(peerCalls).toHaveLength(1);
        expect(peerCalls[0]?.params).not.toHaveProperty("modelSelection");
      } else {
        expect(peerCalls).toEqual([]);
        expect(result).toMatchObject({
          code: "invalid_request",
          message:
            refusal === "pinned"
              ? "personRequired: This thread's account is pinned, and the pin does not reach another machine. Send the work to that machine's coordinator, or ask a person to choose."
              : refusal,
        });
      }
    }),
);

it.effect("a coordinator's linked analysis launch replaces Fable with Opus and caps effort", () =>
  Effect.gen(function* () {
    const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, callerRole: "coordinator", peerCalls },
      {
        environmentId: EnvironmentId.make("environment:linked"),
        modelSelection: { ...workModel, model: "fable", options: [{ id: "effort", value: "max" }] },
        work: "analysis-or-decision",
      },
    );
    expect(peerCalls).toHaveLength(1);
    expect(peerCalls[0]?.params).toMatchObject({
      modelSelection: { ...workModel, model: "opus", options: [{ id: "effort", value: "xhigh" }] },
      message: "Run the part",
    });
    expect(peerCalls[0]?.params).not.toHaveProperty("work");
    expect(launch.result?.modelReason).toBe("Used opus for analysis or a decision.");
  }),
);

it.effect.each([
  { instance: "cursor", driver: "cursor" },
  { instance: "editor", driver: "cursor" },
  { instance: "reviewer", driver: "claudeAgent" },
])("a linked Claude model follows the driver of $instance", ({ instance, driver }) =>
  Effect.gen(function* () {
    const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
    const modelSelection = {
      instanceId: ProviderInstanceId.make(instance),
      model: "claude-opus-4-8",
    };
    const launch = yield* launchForInitiative(
      {
        callerThread: launcherThread,
        callerRole: "chief",
        peerCalls,
        peerDrivers: { [instance]: driver },
      },
      {
        environmentId: EnvironmentId.make("environment:linked"),
        modelSelection,
        ...(instance === "editor" ? {} : { work: "agreed-plan" }),
      },
    );
    const sent = peerCalls.find(({ tool }) => tool === "t3_thread_launch");
    expect(sent?.params).not.toHaveProperty("work");
    expect(sent?.params).toMatchObject({
      modelSelection:
        driver === "claudeAgent" ? { ...modelSelection, model: "sonnet" } : modelSelection,
      message: driver === "claudeAgent" ? `Run the part\n\n${agreedPlanSuffix}` : "Run the part",
    });
    expect(launch.result?.modelReason).toBe(
      driver === "claudeAgent" ? "Used sonnet to carry out an agreed plan." : undefined,
    );
  }),
);

it.effect("a failed linked provider lookup leaves the launch safe to retry", () =>
  Effect.gen(function* () {
    const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
    const launch = yield* launchForInitiative(
      {
        callerThread: launcherThread,
        callerRole: "chief",
        peerCalls,
        peerProviderLookupFailure: transportFailure.replyLost,
      },
      {
        environmentId: EnvironmentId.make("environment:linked"),
        modelSelection: { ...workModel, instanceId: ProviderInstanceId.make("reviewer") },
        work: "agreed-plan",
      },
    );

    expect(launch.result).toMatchObject({
      code: "orchestration_error",
      message:
        "Could not check the provider on the linked computer. No thread was created. It is safe to try again.",
    });
    expect(peerCalls.map(({ tool }) => tool)).toEqual(["orchestrator_capabilities"]);
    expect(launch.launched).toEqual([]);
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const configuredFast: ServerProvider["models"][number]["capabilities"] = {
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
      };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          driver === "claudeAgent"
            ? {
                slug: "claude-opus",
                name: "Opus",
                aliases: ["opus"],
                isCustom: false,
                capabilities: null,
              }
            : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
        ],
        slashCommands: [],
        skills: [],
        // The project folder's own provider config adds a model the machine catalog lacks.
        workspaceSnapshots:
          driver === "codex"
            ? [
                {
                  cwd: "/projects/client-target",
                  checkedAt: "2026-01-01T00:00:00Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
                    {
                      slug: "folder-local",
                      name: "Local",
                      isCustom: false,
                      capabilities: configuredFast,
                    },
                  ],
                },
              ]
            : [],
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
        linked: true,
        overrideModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      const launchWith = (instanceId: string, model: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      for (const [instanceId, model] of [
        ["claudeAgent", "claude-unadvertised"],
        ["codex", "opus"],
      ] as const) {
        expect(yield* launchWith(instanceId, model)).toMatchObject({
          code: "model_unavailable",
          message: expect.stringContaining(
            `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
          ),
        });
      }
      expect(launched).toHaveLength(0);

      expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "Opus" },
      });
      expect(yield* launchWith("codex", "folder-local")).toMatchObject({
        modelSelection: {
          instanceId: "codex",
          model: "folder-local",
          // Nobody chose the Fast tier that the user's Codex config sets.
          options: [{ id: "serviceTier", value: "default" }],
        },
      });
      const byDefault = yield* call("t3_thread_launch", { title: "Fix", projectId });
      expect(byDefault.at(-1)?.result).toMatchObject({
        modelSelection: { model: "gpt-5.4", options: [{ id: "serviceTier", value: "default" }] },
      });
      expect(launched).toHaveLength(3);
    }),
  ),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agent = ProviderInstanceId.make("acp-agent");
      const effort = { id: "effort", value: "high" };
      const yolo = { id: "_t3/session-mode", value: "yolo" };
      const launchAs = (
        runtimeModeCeiling: "approval-required" | "full-access",
        options?: ModelSelection["options"],
      ) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling,
            launched,
            fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
            providers: [
              {
                instanceId: agent,
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
                installed: true,
                status: "ready",
                version: null,
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00Z",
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
                          options: [
                            { id: "default", label: "Default" },
                            { id: "yolo", label: "YOLO" },
                          ],
                          currentValue: "default",
                        },
                        {
                          id: "effort",
                          label: "Effort",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          });
          const result = yield* call("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          }).pipe(Effect.map((collected) => collected.at(-1)?.result));
          return { result, launched };
        });

      const supervised = yield* launchAs("approval-required", [yolo]);
      expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(supervised.launched).toHaveLength(0);

      const saved = yield* launchAs("approval-required");
      expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

      const fullAccess = yield* launchAs("full-access", [yolo]);
      expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
    }),
  ),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const launch = (clientRequestId: string | undefined) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        });

      const first = (yield* launch("fix-1")).at(-1)?.result;
      const retried = (yield* launch("fix-1")).at(-1)?.result;
      const { threadId, runId, next } = first as Record<string, string>;
      // No thread hears that the run ended, so a retry that recovers a lost reply says how to wait too.
      expect(next).toContain(JSON.stringify({ threadId, runId, untilDelegatedWorkSettled: true }));
      expect(retried).toEqual(first);
      yield* launch("fix-2");
      yield* launch(undefined);
      yield* launch(undefined);
      const ids = launched.map((input) => [input.commandId, input.threadId]);
      // The same key sends the same command and thread ids, which the launch
      // service replays instead of starting a second thread.
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
      expect(ids[2]).not.toEqual(ids[0]);
      // Without a key every launch is new.
      expect(ids[3]).not.toEqual(ids[4]);

      const idle = (yield* call("t3_thread_launch", { title: "Idle", projectId })).at(-1)?.result;
      expect(idle).not.toHaveProperty("next");
    }),
  ),
);

it.effect("a thread's launch must name a model, except to retry an accepted one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: launcherThread,
      });
      const launch = (params: { readonly modelSelection?: ModelSelection }) =>
        call("t3_thread_launch", {
          projectId,
          title: "Worker",
          clientRequestId: "worker-1",
          workspaceStrategy: { type: "worktree", baseRef: GitRefName.make("main") },
          ...params,
        }).pipe(Effect.map((results) => results.at(-1)?.result));

      expect(yield* launch({})).toMatchObject({
        code: "invalid_request",
        message:
          'Pass modelSelection. This thread\'s own is {"instanceId":"claudeAgent","model":"claude-opus"}. No thread was created.',
      });
      expect(launched).toHaveLength(0);

      const picked = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-picked" };
      yield* launch({ modelSelection: picked });
      expect(yield* launch({})).toMatchObject({
        threadId: launched[0]?.threadId,
        modelSelection: picked,
      });
    }),
  ),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        workspaceStrategy: { type: "existing_worktree", worktreePath },
      });

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imported = yield* call("t3_thread_import", {
      source: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("thread-there"),
        handoffId: "handoff-alias",
      },
      projectId,
      title: "Moved",
      modelSelection,
      messages: [],
      worktreePath: alias,
    });
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
          workspaceStrategy.type !== "worktree"
            ? Effect.void
            : workspaceStrategy.baseRef === "t3/renamed"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: "Client target",
                    workspaceRoot: "/projects/client-target",
                    baseRef: workspaceStrategy.baseRef,
                  }),
                )
              : workspaceStrategy.branch === "feature/taken"
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBranchExistsError({
                      projectId,
                      projectTitle: "Client target",
                      branch: workspaceStrategy.branch,
                    }),
                  )
                : Effect.void,
      });
      const launchFrom = (baseRef: string, branch?: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        });

      const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
        ),
      });
      expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
      });
      expect(launched).toHaveLength(0);

      expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        });
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const result = (yield* call("t3_thread_launch", { title: "Fix", projectId })).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("refuses an unknown pool before creating a No project folder", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { built, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        launched: [],
      });
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provideContext(built));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const result = yield* call("t3_thread_import", {
        source: { environmentId: "elsewhere", threadId: "thread-there", handoffId: "scratch-move" },
        account: {
          choice: { _tag: "automatic" },
          poolId: "unknown",
          poolOwner: "personal",
          acceptedCrossings: [],
        },
        scratch: "pending:folder",
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({
        code: "handoff_not_imported",
        message: expect.stringMatching(/connect both machines to the app once/i),
      });
      expect(yield* fs.exists(path.join(config.stateDir, "scratch"))).toBe(false);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    name: "with an unknown pool keeps the definitive refusal",
    failure: { code: "handoff_not_imported", message: "Connect both machines to the app once." },
    answered: { code: "handoff_not_imported", message: "Connect both machines to the app once." },
  },
  {
    name: "refused before the checkout with an account proves nothing landed",
    failure: { code: "invalid_request", message: "Nothing was created there. The bundle is gone." },
    answered: { code: "handoff_not_imported", message: "The bundle is gone." },
  },
  {
    name: "refused before anything was written says no thread is here",
    failure: { code: "invalid_request", message: "Nothing was created there. The bundle is gone." },
    answered: { code: "thread_not_found", message: "The bundle is gone." },
  },
  {
    name: "that failed after the thread came back does not say it is missing",
    failure: {
      code: "orchestration_error",
      message: "The thread came back, but the message carrying its work could not start.",
    },
    answered: {
      code: "orchestration_error",
      message: "The thread came back, but the message carrying its work could not start.",
    },
  },
] as const)("an import $name", ({ failure, answered }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const account =
        answered.code === "handoff_not_imported"
          ? {
              choice: { _tag: "automatic" as const },
              poolId: AccountPoolKey.make("pool-a"),
              poolOwner: "personal",
              acceptedCrossings: [],
            }
          : undefined;
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        linked: true,
        launched: [],
        importThread: (input) => {
          expect(input.account).toEqual(account);
          expect(input.source.handoffId).toBe("handoff-failed");
          return Effect.fail(new OrchestratorMcpFailure(failure));
        },
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-failed",
        },
        ...(account && { account }),
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject(answered);
    }),
  ),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(driver === "claudeAgent"
          ? {
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fallbackModel,
        providers,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Fallback",
      });
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: fallbackModel,
      });
      expect(launched[0]?.modelSelection).toEqual(fallbackModel);
    }),
  ),
);

it.effect("a client's launch passes over a hidden environment default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        hiddenEnvironmentModel: { instanceId, model: "claude-opus" },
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
      });
      yield* call("t3_thread_launch", { projectId, title: "Hidden default" });
      expect(launched[0]?.modelSelection).toEqual({ instanceId, model: "claude-sonnet" });
    }),
  ),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const deleted: Array<ProjectId> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        isScratchProject: (id) => id === ProjectId.make("project:client-target"),
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });

      const refused = yield* call("t3_project_delete", { projectId, force: true });

      expect(deleted).toEqual([]);
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/scratch|no project/i),
      });
    }),
  ),
);

<<<<<<< ours
it.effect(
  "refuses forced project deletion by a Codex agent when an archived chat has a worktree",
  () =>
    Effect.gen(function* () {
      const deleted: ProjectId[] = [];
      const caller = liveThreadShell(ThreadId.make("thread:codex-agent"));
      const { projectId, call, built } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        callerThread: caller,
        projectDeletionRole: "agent-chat",
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const projections = yield* ProjectionStoreV2.pipe(Effect.provideContext(built));
      const archived = ThreadId.make("thread:archived-worktree");
      yield* projections.apply(
        threadCreatedEvent(
          "created:caller",
          makeThread(caller.id, now, {
            projectId: caller.projectId,
            providerInstanceId: caller.providerInstanceId,
            modelSelection: caller.modelSelection,
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
      );
      yield* projections.apply(
        threadCreatedEvent(
          "created:archived",
          makeThread(archived, now, {
            projectId,
            archivedAt: now,
            worktreePath: "/worktrees/feature",
          }),
        ),
      );

      const refused = yield* call("t3_project_delete", { projectId, force: true });
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          "Rule: agents do not delete worktrees. Archive or settle the chat and the machine removes its folder after saving it. If it must go now, ask the person to remove it in RuCode.",
      });
      expect(deleted).toEqual([]);
    }),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
||||||| base
it.effect("a project read reports the automatic pull that Settings applies", () =>
=======
it.effect("a project read reports the workspace and automatic pull saved in Settings", () =>
>>>>>>> theirs
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        defaultThreadEnvMode: "local",
        overrideThreadEnvMode: "worktree",
        defaultAutoPull: true,
        launched: [],
      });

      const result = yield* call("t3_project_read", { projectId });

      expect(result.at(-1)?.result).toMatchObject({
        id: projectId,
        defaultThreadEnvMode: "worktree",
        autoPull: true,
      });
    }),
  ),
);

<<<<<<< ours
it.effect("promises no sleep to a remote launcher when the time given has passed", () =>
  Effect.gen(function* () {
    const senderThread = {
      environmentId: EnvironmentId.make("environment:origin"),
      threadId: ThreadId.make("thread:origin-planner"),
      title: "Remote plan",
    };
    const launch = yield* launchForInitiative(
      { linked: true, senderThread, coordinatorStore: true },
      { driverDoneBy: "1970-01-01T00:00:00.000Z" },
    );
    expect(launch.result?.launchRecord).toMatchObject({
      notDoneReason: "The launching thread is not on this machine, so it will not sleep.",
    });
  }),
);

it.effect.each(["chief", "coordinator"] as const)(
  "a %s's spending limit does not say whose chat a launch is",
  (callerRole) =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const peerCalls: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
      const { call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        callerThread: launcherThread,
        callerRole,
        providers: launchWorkProviders,
        launched,
        peerCalls,
      });
      for (const environmentId of [undefined, EnvironmentId.make("environment:linked")]) {
        const refused = yield* call("t3_thread_launch", {
          title: "Design the page",
          modelSelection: workModel,
          work: "analysis-or-decision",
          driverBudgetUsd: 5,
          ...(environmentId && { environmentId }),
        });
        expect(refused.at(-1)?.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("forPerson"),
        });
      }
      expect([...launched, ...peerCalls]).toEqual([]);
    }),
);

it.effect("marks a chat launched for the person before it exists", () =>
  Effect.gen(function* () {
    const marked: Array<ThreadId> = [];
    const launch = yield* launchForInitiative(
      { callerThread: launcherThread, callerRole: "coordinator" },
      { forPerson: true, work: "analysis-or-decision" },
    ).pipe(
      Effect.provideService(CoordinatorService.CoordinatorService, {
        markPersonChat: (threadId: ThreadId) => Effect.sync(() => void marked.push(threadId)),
      } as unknown as CoordinatorService.CoordinatorService["Service"]),
    );

    expect(launch.threadId).toBeDefined();
    expect(marked).toEqual([launch.threadId]);
  }),
||||||| base
=======
it.live("notifyOnCompletion wakes the caller after a restart resumes the launched thread", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("launch-notice-restart");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "claude-test" };
    const projectId = ProjectId.make("project:launch-notice");
    const callerId = ThreadId.make("thread:launch-notice-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-notice-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    yield* Effect.provide(Effect.void, databaseLayer);
    // Each build is a server on the same database; the second runs startup recovery.
    const makeServer = (restarted: boolean) =>
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-launch-notice-",
              name: "launch-notice-restart",
              databaseLayer,
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              settings: { continueThreadsAfterServerUpdate: true },
              runEffectWorker: true,
              recoverOnStartup: restarted,
            }),
            ProviderRegistryMock.layer([]),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider-session:launch-notice",
              thread: {
                threadId: callerId,
                providerSessionId: "provider-session:launch-notice",
                providerInstanceId: instanceId,
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
            DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
        Layer.fresh,
      );
    const seen = Effect.fnUntraced(function* (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const eventSink = yield* EventSink.EventSinkV2;
      return yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(({ event }) => predicate(event)),
        Stream.runHead,
      );
    });

    const turnStarted = Effect.fnUntraced(function* (index: number) {
      const known = new Set(turns.slice(0, index).map((entry) => entry.turn.attemptId));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          !known.has(event.payload.runAttemptId),
      );
      return turns[index]!;
    });
    const completeTurn = Effect.fnUntraced(function* ({
      turn,
      events,
    }: McpToolkitSupport.ScriptedStartedTurn) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = providerTurns.find((entry) => entry.runAttemptId === turn.attemptId)!;
      const completedAt = yield* DateTime.now;
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      );
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make("seed:project:launch-notice"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "launch-notice",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-caller"),
        threadId: callerId,
        projectId,
        title: "Caller",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-caller"),
        threadId: callerId,
        messageId: MessageId.make("message:start-caller"),
        text: "Launch a thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = yield* turnStarted(0);
      const toolkit = yield* ProjectToolkit;
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Child",
          message: "Long work",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runDrain);
      yield* turnStarted(1);
      yield* completeTurn(caller);
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService)
        .prepareForShutdown;
    }).pipe(Effect.provide(makeServer(false)));

    yield* Effect.gen(function* () {
      const resumed = yield* turnStarted(2);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = yield* orchestrator.getThreadProjection(resumed.turn.threadId);
      expect(child.runs.at(-1)?.restartContinuationOfRunId).toBe(turns[1]!.turn.runId);
      yield* completeTurn(resumed);
      const woken = yield* seen(
        (event) =>
          event.type === "run.created" &&
          event.threadId === callerId &&
          event.payload.id !== turns[0]!.turn.runId,
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.flatten));
      expect(Option.isSome(woken), "the caller hears that the resumed run ended").toBe(true);
    }).pipe(Effect.provide(makeServer(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
>>>>>>> theirs
);
