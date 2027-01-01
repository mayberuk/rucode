import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  EventId,
  ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpThreadReadView,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { THREAD_ORIGINS } from "../orchestration-v2/threadOrigins.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountSignInStatus } from "@t3tools/contracts/accounts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as AccountAsks from "../accounts/ask/AccountAsks.ts";
import { AccountAskSlot } from "../accounts/ask/accountGrant.ts";
import * as AccountSwitchingState from "../accounts/switching/AccountSwitchingState.ts";
import * as AccountRegistry from "../accounts/AccountRegistry.ts";
import * as AccountTurnPlanner from "../accounts/switching/AccountTurnPlanner.ts";
import * as ClaudePoolMemory from "../accounts/pools/ClaudePoolMemory.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { freshHandoff } from "./threadFreshHandoff.ts";

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadView);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeCreateThreadsResult = Schema.decodeUnknownEffect(OrchestratorMcpCreateThreadsResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeForkResult = Schema.decodeUnknownEffect(Schema.Struct({ targetThreadId: ThreadId }));
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../../testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    return {
      ...transcript,
      entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const codexProviderSnapshot: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [{ slug: codexModel, name: codexModel, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

describe("orchestrator MCP toolkit", () => {
  it.live("reports long child results", () =>
    Effect.gen(function* () {
      const result = longFollowupResult;
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result);
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
      const layerConfig = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-orchestrator-mcp-toolkit-",
      }).pipe(Layer.provide(NodeServices.layer));
      const layerSettings = ServerSettings.layerTest();
      const environmentId = EnvironmentId.make("environment:mcp-replay");
      const layerEnvironment = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.succeed(descriptorOf(environmentId, "MCP Replay")),
        }),
      );
      const layerSecrets = ServerSecretStore.layer.pipe(
        Layer.provideMerge(layerConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
        // The transcript ends before the parent's wake, so wakes are dropped.
        {
          databaseLayer: layerDatabase,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        },
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      const layerThreads = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (service) =>
          ThreadManagementService.ThreadManagementService.of({
            ...service,
            getThreadRecords: (threadId, fields, filter) =>
              Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
              ),
          }),
        ),
      ).pipe(
        Layer.provide(ThreadManagementService.layer),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        Layer.provideMerge(
          ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
        ),
        Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
        Layer.provideMerge(layerDatabase),
      );
      const layerPeers = PeerMcpClient.layer.pipe(
        Layer.provideMerge(PeerLinks.layer),
        Layer.provide(FetchHttpClient.layer),
      );
      const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
        Layer.provideMerge(layerPeers),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerSecrets),
        Layer.provideMerge(layerThreads),
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const layerProviderRegistry = ProviderRegistryMock.layer([codexProviderSnapshot]);
      const layerAdapterRegistry = CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(
        transcript,
      ).pipe(Layer.provide(McpProviderSessions.layer));
      const layerTest = Layer.mergeAll(
        McpHttpServer.layerOrchestratorToolkit,
        McpHttpServer.layerThreadToolkit,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(layerAdapterRegistry),
        Layer.provide(layerProviderRegistry),
        Layer.provideMerge(layerSupport),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();
        const retriedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        expect(retriedCall.structuredContent).toMatchObject({
          taskId: delegated.taskId,
          childThreadId: delegated.childThreadId,
        });
        expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: queuedFollowupPrompt,
          mode: "queue",
          clientRequestId: "delegated-child-replay-queued-1",
        });
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const beforeSelfRead = threadRecordReads.length;
        yield* invoke("t3_thread_read", { threadId: parentThreadId, limit: 1 });
        expect(
          threadRecordReads
            .slice(beforeSelfRead)
            .some(({ fields }) => fields.includes("subagents")),
        ).toBe(false);

        const beforeProgress = threadRecordReads.length;
        const progress = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 1,
          include: ["ids"],
        });
        const progressPage = yield* decodeThreadRead(progress.structuredContent);
        expect(progressPage.items.map((item) => item.runId)).toEqual([runningFollowup.runId]);
        expect(
          threadRecordReads
            .slice(beforeProgress)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        const recordReadCountBefore = threadRecordReads.length;
        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(
          threadRecordReads
            .slice(recordReadCountBefore)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: result,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The earlier delegated run is not this run's work, so no thread-wide pending read runs.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(0);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        // An outline shows only an answer's start, whatever else the call asks for.
        const outlined = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          view: "outline",
          maxCharsPerItem: 50_000,
        });
        expect(outlined.isError).not.toBe(true);
        const { outline } = yield* decodeThreadRead(outlined.structuredContent);
        expect(outline?.entries.at(-1)?.answer?.startsWith(result.slice(0, 100))).toBe(true);
        const afterOutline = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterOutline.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          const parentlessPage = yield* decodeThreadRead(parentlessRead.structuredContent);
          expect(firstPage.items.map((item) => [item.itemId, item.text])).toEqual(
            parentlessPage.items.map((item) => [item.itemId, item.text]),
          );
        }
        const readWith = (args: object, as = invocation) =>
          invoke(
            "t3_thread_read",
            { threadId: delegated.childThreadId, limit: 100, ...args },
            as,
          ).pipe(Effect.flatMap((answer) => decodeThreadRead(answer.structuredContent)));
        const { thread, recentRuns, items, ...page } = yield* readWith(
          {},
          { ...invocation, thread: undefined },
        );
        const child = yield* orchestrator.getThreadProjection(delegated.childThreadId!);
        expect(thread.sessionIds).toEqual([child.providerThreads[0]!.nativeThreadRef!.nativeId]);
        expect(recentRuns).toBeDefined();
        expect(recentRuns).not.toEqual([]);

        const shortThread = {
          threadId: delegated.childThreadId,
          title: thread.title,
          link: thread.link,
          status: "completed",
          itemCount: thread.itemCount,
        };
        const fullItem = items.find((item) => item.itemId === finalItem!.itemId)!;
        expect(firstPage).toEqual({ ...page, thread: shortThread, items: expect.any(Array) });
        expect(finalItem).toEqual({
          position: fullItem.position,
          type: "assistant_message",
          createdBy: "agent",
          text: result.slice(0, 500),
          itemId: fullItem.itemId,
          textTruncated: true,
          nextTextOffset: 500,
          updatedAt: fullItem.updatedAt,
        });

        // An agent's items leave out unset fields and defaults, which toEqual treats as undefined.
        const agentItems = items.map((item) => ({
          ...item,
          visibility: undefined,
          sourceThreadId: undefined,
          status: item.status === "completed" ? undefined : item.status,
          title: item.title ?? undefined,
          messageId: item.messageId ?? undefined,
          createdBy: item.createdBy ?? undefined,
          creationSource: item.creationSource ?? undefined,
          textTruncated: item.textTruncated || undefined,
        }));
        const short = { ...page, thread: shortThread, items: firstPage.items };
        expect(yield* readWith({ include: ["ids"] })).toEqual({ ...short, items: agentItems });
        expect(yield* readWith({ include: ["thread", "runs"] })).toEqual({
          ...short,
          thread,
          recentRuns,
        });
        const { recentRuns: tenRuns } = yield* readWith(
          { runLimit: 10 },
          { ...invocation, thread: undefined },
        );
        expect(tenRuns!.length).toBeGreaterThan(recentRuns!.length);
        expect(yield* readWith({ runLimit: 10 })).toEqual({ ...short, recentRuns: tenRuns });
        expect(yield* readWith({ include: ["all"] })).toEqual({
          ...page,
          thread,
          recentRuns,
          items: agentItems,
        });
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);

        const forkCall = yield* invoke("t3_thread_transfer", {
          action: "fork",
          threadId: delegated.childThreadId,
        });
        expect(forkCall.isError, JSON.stringify(forkCall.content)).not.toBe(true);
        const { targetThreadId } = yield* decodeForkResult(forkCall.structuredContent);
        const fork = yield* orchestrator.getThreadProjection(targetThreadId);
        expect(fork.thread.modelSelection).toEqual(codexSelection);
        expect(fork.thread.forkedFrom).toMatchObject({ threadId: delegated.childThreadId });
        // The account owner check reads this: the fork's own link names only the chat it copied.
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`
            SELECT cause_thread_id FROM thread_owner_causes WHERE thread_id = ${targetThreadId}
          `,
        ).toEqual([{ cause_thread_id: parentThreadId }]);
        // Archiving detaches the provider session, so it must not land under the caller's own turn.
        const beforeSelfArchive = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(beforeSelfArchive.runs.map((run) => run.status)).toContain("running");
        yield* invoke("t3_thread_organize", { action: "archive" });
        const afterSelfArchive = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(afterSelfArchive.thread.archivedAt).toBeNull();
      }).pipe(Effect.provide(layerTest));
    }),
  );
});

const askedInstanceId = ProviderInstanceId.make("claudeAgent_account_3");
const spareInstanceId = ProviderInstanceId.make("claudeAgent_account_4");
const askedKey = AccountKey.make("account:asked");
const spareKey = AccountKey.make("account:spare");
const claudePool = AccountPoolKey.make("claudeAgent:personal");
const claudeModel = "claude-sonnet-5";

interface AccountCase {
  readonly name: string;
  readonly asked?: AccountSignInStatus;
  readonly askedUsed?: number;
  readonly spareUsed?: number;
  readonly withoutPlanner?: boolean;
  /** The target repeats its instance as `account`. */
  readonly byAccount?: boolean;
  /** The target also names the pool. */
  readonly byPool?: boolean;
  /** The login refuses, with a personal asked account and a company spare held as Backup. */
  readonly refuses?: boolean;
  /** Who the pool book says owns the spare account. */
  readonly spareOwner?: string;
  readonly spareRemoved?: boolean;
  /** Provider sessions start turns that never end. */
  readonly sessions?: boolean;
  readonly used: ProviderInstanceId;
  readonly notice: string | undefined;
}

const accountSnapshot = (
  entry: AccountCase,
  environmentId: EnvironmentId,
  checked?: ReadonlySet<ProviderInstanceId>,
) => {
  const at = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");
  const resetsAt = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
  const stamp = { at: 0, by: environmentId };
  const existence = { removed: false, stamp };
  const accounts = [
    { key: askedKey, instanceId: askedInstanceId, used: entry.askedUsed ?? 10 },
    { key: spareKey, instanceId: spareInstanceId, used: entry.spareUsed ?? 10 },
  ];
  const book: AccountPoolBook = {
    version: 1,
    accounts: accounts.map(({ key }) => ({
      key,
      owner: (key === spareKey && entry.spareOwner) || "personal",
      kind: "plan",
      provider: "claudeAgent",
      existence: { ...existence, removed: key === spareKey && entry.spareRemoved === true },
      settings: { name: key, icon: "house", color: "#9a5bd8", stamp },
    })),
    pools: [
      {
        id: claudePool,
        provider: "claudeAgent",
        existence: { ...existence, replacedBy: null },
        settings: {
          name: null,
          owner: "personal",
          keep: { _tag: "percent", left: 2 },
          switchAutomatically: true,
          stamp,
        },
      },
    ],
    memberships: accounts.map(({ key }) => ({
      accountKey: key,
      poolId: claudePool,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { order: 0, backup: entry.refuses === true && key === spareKey, keep: null, stamp },
    })),
    machineDefaults: [],
    instances: accounts.map(({ key, instanceId }) => ({
      environmentId,
      instanceId,
      accountKey: key,
      poolId: claudePool,
      sharesLoginOf: null,
      stamp,
    })),
  };
  const statusOf = (instanceId: ProviderInstanceId) =>
    instanceId === askedInstanceId ? (entry.asked ?? "signedIn") : "signedIn";
  return {
    registry: {
      environmentId,
      machineScope: "any" as const,
      accounts: entry.refuses
        ? [
            { key: askedKey, provider: "claudeAgent", planKind: "individual", plan: "max" },
            { key: spareKey, provider: "claudeAgent", planKind: "organization", plan: "team" },
          ].map((account) => ({ ...account, label: account.key, organizationId: "org" }) as never)
        : [],
      pools: [],
      signIns: accounts.map(({ key, instanceId }) => ({
        instanceId,
        accountKey: key,
        origin: "addAccount" as const,
        status: statusOf(instanceId),
        mismatchKind: null,
        observedAccountKey: checked?.has(instanceId) ? key : null,
        loginExpiresAt: null,
        boundaryOverride: false,
        eligibleForAutomatic: statusOf(instanceId) === "signedIn",
        checkedAt: at,
      })),
    },
    book,
    providers: [],
    readings: accounts.map(({ key, used }) => ({
      accountKey: key,
      providerInstanceIds: [],
      windows: [
        {
          windowId: "weekly",
          kind: "weekly" as const,
          label: "Weekly",
          usedPercent: used,
          resetsAt,
          windowDurationMins: 10_080,
          observedAt: at,
          stale: false,
          pointsPerHour: null,
          pace: null,
          runsOutAt: null,
          unusedAtResetPercent: null,
        },
      ],
      limitedUntil: null,
      activeSessions: 0,
      lastReadingAt: at,
    })),
    settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    readAt: at,
  };
};

/** A runtime that takes every turn and never ends one. */
const openFakeSession =
  (instanceId: ProviderInstanceId, starts: Queue.Queue<ProviderInstanceId>) =>
  (input: Parameters<ProviderAdapter.ProviderAdapter["Service"]["openSession"]>[0]) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const driver = ProviderDriverKind.make("claudeAgent");
      return {
        instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? "/workspace",
          model: input.modelSelection.model,
          capabilities: ClaudeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: ({ threadId }: { readonly threadId: ThreadId }) =>
          Effect.succeed({
            id: ProviderThreadId.make(`provider:${threadId}:${instanceId}`),
            driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: threadId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }: { readonly providerThread: unknown }) =>
          Effect.succeed(providerThread),
        startTurn: () => Effect.asVoid(Queue.offer(starts, instanceId)),
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
    });

const runAccountCase = <E = never, R = never>(
  entry: AccountCase,
  tool:
    | "delegate_task"
    | "create_threads"
    | "fresh_handoff"
    | ((env: AccountEnv) => Effect.Effect<void, E, R>),
) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("environment:mcp-accounts");
    const cwd = yield* checkpointWorkspace("mcp-account-notice");
    const providerInstances = Object.fromEntries(
      [askedInstanceId, spareInstanceId].map((instanceId) => [
        instanceId,
        { driver: ProviderDriverKind.make("claudeAgent"), enabled: true, config: {} },
      ]),
    );
    const settings = {
      providerInstances,
      ...(entry.refuses && { accountOwnerCheck: { mode: "refuse" as const } }),
    };
    const parentInstanceId = entry.refuses ? askedInstanceId : spareInstanceId;
    let live: AccountCase = { ...entry, askedUsed: 10, spareUsed: 10 };
    const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const starts = yield* Queue.unbounded<ProviderInstanceId>();
    const layerAdapterRegistry = ProviderAdapterRegistry.layerFromAdapters(
      [askedInstanceId, spareInstanceId].map(
        (instanceId) =>
          ({
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: entry.sessions
              ? openFakeSession(instanceId, starts)
              : () => Effect.die("The effect worker is off"),
          }) as unknown as ProviderAdapter.ProviderAdapter["Service"],
      ),
    );
    const layerThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
      ),
      Layer.provideMerge(
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry(
            { name: "mcp-account-notice" },
            layerAdapterRegistry,
            { databaseLayer: layerDatabase, runEffectWorker: false, settings },
          ),
          ServerSettings.layerTest(settings),
        ),
      ),
      Layer.provideMerge(layerDatabase),
    );
    const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(
        PeerMcpClient.layer.pipe(
          Layer.provideMerge(PeerLinks.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.succeed(descriptorOf(environmentId, "MCP accounts")),
          }),
        ),
      ),
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-accounts-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Layer.provideMerge(layerThreads),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    // As after a restart: a sign-in is observed only once its login check has run.
    const checked = new Set<ProviderInstanceId>();
    const layerPlanner = entry.withoutPlanner
      ? Layer.empty
      : AccountTurnPlanner.layerWithServices.pipe(
          Layer.provide(
            Layer.mergeAll(
              ProjectionStore.layer,
              ProjectStore.layer,
              UsageLedgerStore.layer,
              Layer.succeed(ClaudePoolMemory.ClaudePoolMemory, {
                prepare: () => Effect.succeed(null),
              }),
              Layer.succeed(AccountSwitchingState.AccountSwitchingState, {
                snapshot: Effect.sync(() => accountSnapshot(live, environmentId)),
                refresh: () => Effect.die("unused"),
              }),
              ServerSettings.layerTest(settings),
              SecureRandom.layerWebCrypto,
              entry.refuses
                ? Layer.succeed(AccountRegistry.AccountRegistry, {
                    subscribe: () =>
                      Stream.sync(() => accountSnapshot(live, environmentId, checked).registry),
                    recheck: ({ instanceId }: { readonly instanceId?: ProviderInstanceId }) =>
                      Effect.sync(() => {
                        if (instanceId) checked.add(instanceId);
                      }),
                  } as unknown as AccountRegistry.AccountRegistry["Service"])
                : Layer.empty,
            ).pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
          ),
        );
    const layerAsks = AccountAsks.layer.pipe(Layer.provide(ProjectionStore.layer));
    const layerTest = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      ProviderRuntimeRecovery.layer,
      layerPlanner,
    ).pipe(
      Layer.provideMerge(layerAsks),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerAdapterRegistry.pipe(Layer.provide(McpProviderSessions.layer))),
      Layer.provide(
        ProviderRegistryMock.layer(
          [askedInstanceId, spareInstanceId].map((instanceId) => ({
            ...codexProviderSnapshot,
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            models: [{ slug: claudeModel, name: claudeModel, isCustom: false, capabilities: null }],
          })),
        ),
      ),
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(layerSupport),
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const server = yield* McpServer.McpServer;
      const parentSelection = { instanceId: parentInstanceId, model: claudeModel };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:accounts:create"),
        threadId: parentThreadId,
        projectId,
        title: "Accounts parent",
        modelSelection: parentSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:accounts:start"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:accounts:start"),
        text: parentPrompt,
        attachments: [],
        modelSelection: parentSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      // The parent has to have started, as the caller of a tool has.
      if (entry.refuses || entry.sessions) yield* worker.drain();
      if (entry.sessions) yield* Queue.take(starts);
      live = entry;
      const scope = {
        environmentId,
        requestNamespace: "mcp-accounts",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "mcp-accounts",
          providerInstanceId: parentInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 1,
      };
      const refusedRun = Effect.fnUntraced(function* (childThreadId: ThreadId) {
        // A launch prepares its workspace on its own fiber, so the run's effects arrive later.
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        yield* orchestrator
          .streamStoredEventsFrom({ threadId: childThreadId, afterSequence: 0 })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" && stored.event.payload.status === "failed",
            ),
            Stream.runHead,
          );
        const child = yield* orchestrator.getThreadProjection(childThreadId);
        expect(child.runs.map((run) => [run.providerInstanceId, run.status])).toEqual([
          [spareInstanceId, "failed"],
        ]);
        expect(child.attempts).toHaveLength(1);
        expect(JSON.stringify(child.turnItems)).toContain(
          "it is a company account and this chat counts as personal",
        );
      });
      if (typeof tool === "function") {
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        return yield* tool({
          scope,
          starts,
          setCase: (patch) => {
            live = { ...live, ...patch };
          },
          call: (name, args) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, client),
              ),
        });
      }
      if (tool === "fresh_handoff") {
        yield* (yield* ProjectService.ProjectService).create({
          commandId: CommandId.make("command:accounts:project"),
          projectId,
          title: "Accounts",
          workspaceRoot: cwd,
        });
        const file = `${cwd}/handoff.md`;
        yield* (yield* FileSystem.FileSystem).writeFileString(file, "# Next\n\nCarry on.\n");
        const started = yield* freshHandoff(scope, { file, account: spareInstanceId }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
        return yield* refusedRun(started.threadId);
      }
      const target = {
        providerInstanceId: askedInstanceId,
        model: claudeModel,
        ...(entry.byAccount && { account: askedInstanceId }),
        ...(entry.byPool && { pool: claudePool }),
      };
      const clientRequestId = "named-account-launch";
      const call = server
        .callTool({
          name: tool,
          arguments:
            tool === "delegate_task"
              ? { task: delegatedPrompt, target, mode: "async", clientRequestId }
              : { threads: [{ prompt: delegatedPrompt, target }], clientRequestId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const readReply = (result: McpSchema.CallToolResult) =>
        tool === "delegate_task"
          ? decodeDelegateTaskResult(result.structuredContent)
          : Effect.map(
              decodeCreateThreadsResult(result.structuredContent),
              ({ threads }) => threads[0]!,
            );
      const expectedSpan =
        tool === "delegate_task"
          ? "OrchestratorMcpService.delegateTask"
          : "OrchestratorMcpService.createThreads";
      const spans: Tracer.Span[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          if (span.name === expectedSpan) spans.push(span);
          return span;
        },
      });
      const reply = yield* readReply(yield* call.pipe(Effect.withTracer(tracer)));
      expect(spans.map((span) => span.attributes.get("thread.origin"))).toEqual([
        tool === "delegate_task" ? "delegate-task" : "create-threads",
      ]);
      const childThreadId = "taskId" in reply ? localChild(reply.childThreadId) : reply.threadId;
      if (entry.refuses) return yield* refusedRun(childThreadId);
      const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
      expect(run.providerInstanceId).toBe(entry.used);
      expect(reply.providerInstanceId).toBe(entry.used);
      expect(reply.accountNotice).toBe(entry.notice);

      const replayed = yield* readReply(yield* call);
      expect("taskId" in replayed ? localChild(replayed.childThreadId) : replayed.threadId).toBe(
        childThreadId,
      );
      expect(replayed).not.toHaveProperty("accountNotice");
    }).pipe(Effect.provide(layerTest));
  }).pipe(
    Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, { current: null }),
    Effect.provideService(AccountAskSlot, { current: null }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Effect.scoped,
  );

interface AccountEnv {
  readonly scope: McpInvocationContext.McpInvocationScope;
  /** The instance of every turn a provider session took, in order. */
  readonly starts: Queue.Queue<ProviderInstanceId>;
  readonly setCase: (patch: Partial<AccountCase>) => void;
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<
    McpSchema.CallToolResult,
    Effect.Error<ReturnType<McpServer.McpServer["Service"]["callTool"]>>
  >;
}

/** Waits for a thread's newest run to reach a status. */
const newestRun = Effect.fnUntraced(function* (threadId: ThreadId, status: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
    Stream.filter((projection) => projection.runs.at(-1)?.status === status),
    Stream.runHead,
  );
  return yield* orchestrator.getThreadProjection(threadId);
});

/** Every thread but the parent. */
const startedThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly threadId: string }>`
    SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
    WHERE thread_id <> ${parentThreadId}
  `;
  return rows.map((row) => ThreadId.make(row.threadId));
});

const askStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly state: string }>`SELECT state FROM account_asks`;
  return rows.map((row) => row.state);
});

/** Runs `change` and waits until the open cards change because of it. */
const afterAsksChange = <E, R>(change: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const asks = yield* AccountAsks.AccountAsks;
    const seen = yield* asks.changes.pipe(
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* change;
    yield* Fiber.join(seen);
  });

const textOfResult = (result: McpSchema.CallToolResult) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");

const parentTexts = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return (yield* orchestrator.getThreadProjection(parentThreadId)).messages.map(
    (message) => message.text,
  );
});

const spareTarget = {
  providerInstanceId: spareInstanceId,
  model: claudeModel,
  account: spareInstanceId,
};
const askArgs = (tool: "delegate_task" | "create_threads", target: object = spareTarget) =>
  tool === "delegate_task"
    ? { task: delegatedPrompt, target, mode: "async" }
    : { threads: [{ prompt: delegatedPrompt, target }] };

/** The pool book says the spare is a company account, so naming it is refused at the tool. */
const refusedAtTool: AccountCase = {
  name: "ask",
  refuses: true,
  sessions: true,
  spareOwner: "org:company",
  used: spareInstanceId,
  notice: undefined,
};
/** Only the login says so, so the refusal comes when the session starts. */
const refusedAtStart: AccountCase = {
  name: "ask at start",
  refuses: true,
  sessions: true,
  used: spareInstanceId,
  notice: undefined,
};

const onlyAsk = Effect.gen(function* () {
  const listed = yield* (yield* AccountAsks.AccountAsks).open;
  expect(listed).toHaveLength(1);
  return listed[0]!;
});

describe("asking the person for an account", () => {
  it.live.each(["delegate_task", "create_threads"] as const)(
    "%s: Allow starts exactly that request once, across a double tap and a restart",
    (tool) =>
      runAccountCase(refusedAtTool, ({ call, starts }) =>
        Effect.gen(function* () {
          const asks = yield* AccountAsks.AccountAsks;
          const sql = yield* SqlClient.SqlClient;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const refused = yield* call(tool, askArgs(tool));
          expect(refused.isError).toBe(true);
          expect(textOfResult(refused)).toContain("personRequired: The person has been asked");
          const ask = yield* onlyAsk;
          expect(ask).toMatchObject({
            threadId: parentThreadId,
            accountName: spareKey,
            words: delegatedPrompt,
            limitUsd: null,
          });
          expect(yield* startedThreads).toEqual([]);

          const taps = yield* Effect.all(
            [asks.answer(ask.id, true, null), asks.answer(ask.id, true, null)],
            { concurrency: 2 },
          );
          expect(taps.toSorted()).toEqual([false, true]);
          const [childThreadId, ...more] = yield* startedThreads;
          expect(more).toEqual([]);
          expect(yield* Queue.take(starts)).toBe(spareInstanceId);
          const child = yield* orchestrator.getThreadProjection(childThreadId!);
          expect(child.runs.map((run) => run.providerInstanceId)).toEqual([spareInstanceId]);
          expect(child.thread.personAccountPick).toEqual({
            accountKey: spareKey,
            threadId: childThreadId,
          });
          expect((yield* parentTexts).join("\n")).toContain("your request has started");

          // The server died after the start and before recording it.
          expect(yield* Queue.size(starts)).toBe(0);
          yield* sql`UPDATE account_asks SET state = 'starting'`;
          yield* afterAsksChange(asks.start);
          expect(yield* askStates).toEqual(["done"]);
          expect(yield* startedThreads).toEqual([childThreadId]);
          expect((yield* orchestrator.getThreadProjection(childThreadId!)).runs).toHaveLength(1);
          expect(yield* Queue.size(starts)).toBe(0);

          // The answer covered one start, so the next one is asked again.
          const again = yield* call(tool, askArgs(tool));
          expect(again.isError).toBe(true);
          expect(yield* startedThreads).toEqual([childThreadId]);
          expect((yield* onlyAsk).id).not.toBe(ask.id);
        }),
      ),
  );

  it.live("No tells the agent the reason and starts nothing", () =>
    runAccountCase(refusedAtTool, ({ call }) =>
      Effect.gen(function* () {
        const asks = yield* AccountAsks.AccountAsks;
        yield* call("delegate_task", askArgs("delegate_task"));
        const ask = yield* onlyAsk;
        expect(yield* asks.answer(ask.id, false, "use the personal one")).toBe(true);
        expect(yield* asks.answer(ask.id, true, null)).toBe(false);
        expect(yield* startedThreads).toEqual([]);
        expect((yield* parentTexts).join("\n")).toContain(
          "said no to account:spare, writing: “use the personal one”",
        );
      }),
    ),
  );

  it.live.each(["delegate_task", "create_threads"] as const)(
    "%s: Allow still starts after the asking turn ended",
    (tool) =>
      runAccountCase(refusedAtTool, ({ call, starts }) =>
        Effect.gen(function* () {
          const asks = yield* AccountAsks.AccountAsks;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* call(tool, askArgs(tool));
          const ask = yield* onlyAsk;
          const [run] = (yield* orchestrator.getThreadProjection(parentThreadId)).runs;
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:asking-turn-completed"),
                type: "run.updated",
                threadId: parentThreadId,
                runId: run!.id,
                occurredAt: now,
                payload: { ...run!, status: "completed", completedAt: now },
              },
            ],
          });
          expect(yield* asks.answer(ask.id, true, null)).toBe(true);
          expect((yield* parentTexts).join("\n")).toContain("your request has started");
          // The note wakes the asking chat, so two turns start.
          expect((yield* Queue.takeN(starts, 2)).toSorted()).toEqual([
            askedInstanceId,
            spareInstanceId,
          ]);
          expect(yield* startedThreads).toHaveLength(1);
        }),
      ),
  );

  it.live("the chat's own work goes on while a request waits", () =>
    runAccountCase(refusedAtTool, ({ call }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const ownTurn = orchestrator
          .getThreadProjection(parentThreadId)
          .pipe(Effect.map((parent) => parent.runs.map((run) => run.status)));
        yield* call("delegate_task", askArgs("delegate_task"));
        const ask = yield* onlyAsk;
        expect(yield* ownTurn).toEqual(["running"]);

        const own = { providerInstanceId: askedInstanceId, model: claudeModel };
        yield* call("delegate_task", { task: "Sort the spare parts.", target: own, mode: "async" });
        const [helperThreadId] = yield* startedThreads;
        const helper = yield* newestRun(helperThreadId!, "running");
        expect(helper.runs.map((run) => run.providerInstanceId)).toEqual([askedInstanceId]);
        expect(yield* ownTurn).toEqual(["running"]);
        expect((yield* onlyAsk).id).toBe(ask.id);
      }),
    ),
  );

  it.live("two tasks with one title stay two questions, through another start and an Allow", () =>
    runAccountCase(refusedAtTool, ({ call }) =>
      Effect.gen(function* () {
        const asks = yield* AccountAsks.AccountAsks;
        const own = { providerInstanceId: askedInstanceId, model: claudeModel };
        const review = (task: string, target?: typeof own) => ({
          ...askArgs("delegate_task", target),
          task,
          title: "Review",
        });
        yield* call("delegate_task", review("Review part A."));
        yield* call("delegate_task", review("Review part B."));
        yield* call("delegate_task", review("Review part C.", own));
        const open = yield* asks.open;
        expect(open).toHaveLength(2);
        expect(yield* asks.answer(open[0]!.id, true, null)).toBe(true);
        expect((yield* asks.open).map((ask) => ask.id)).toEqual([open[1]!.id]);
      }),
    ),
  );

  it.live.each(["t3_thread_launch", "delegate_task", "create_threads"] as const)(
    "%s: one title with two tasks asks twice, and the task started elsewhere closes its card",
    (tool) =>
      runAccountCase(refusedAtTool, ({ call }) =>
        Effect.gen(function* () {
          const asks = yield* AccountAsks.AccountAsks;
          yield* (yield* ProjectService.ProjectService).create({
            commandId: CommandId.make("command:accounts:project"),
            projectId,
            title: "Accounts",
            workspaceRoot: yield* checkpointWorkspace("mcp-account-launch"),
          });
          const own = { providerInstanceId: askedInstanceId, model: claudeModel };
          const review = (task: string, target: typeof own | typeof spareTarget = spareTarget) =>
            tool === "delegate_task"
              ? { task, title: "Review", target, mode: "async" }
              : tool === "create_threads"
                ? { threads: [{ prompt: task, title: "Review", target }] }
                : {
                    title: "Review",
                    message: task,
                    modelSelection: { instanceId: target.providerInstanceId, model: target.model },
                    ...("account" in target && { account: target.account }),
                  };
          yield* call(tool, review("Review part A."));
          const first = yield* onlyAsk;
          yield* call(tool, review("Review part B."));
          const open = yield* asks.open;
          expect(open).toHaveLength(2);
          expect(open.map((ask) => ask.words).toSorted()).toEqual([
            "Review: Review part A.",
            "Review: Review part B.",
          ]);
          const elsewhere = yield* call(tool, review("Review part A.", own));
          expect(elsewhere.isError).toBe(false);
          expect((yield* asks.open).map((ask) => ask.id)).toEqual(
            open.map((ask) => ask.id).filter((id) => id !== first.id),
          );
        }),
      ),
  );

  const closers = [
    "withdrawn by the agent",
    "replaced by the agent",
    "started another way",
    "stopped",
    "archived",
    "deleted",
    "without its account",
  ] as const;
  it.live.each(closers)("a card goes when it is %s", (closer) =>
    runAccountCase(refusedAtTool, ({ call, setCase }) =>
      Effect.gen(function* () {
        const asks = yield* AccountAsks.AccountAsks;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* call("delegate_task", askArgs("delegate_task"));
        const ask = yield* onlyAsk;
        const thread = { threadId: parentThreadId, commandId: CommandId.make("command:close") };
        if (closer === "withdrawn by the agent") {
          const cancelled = yield* call("task_cancel", { taskId: `account-ask:${ask.id}` });
          expect(cancelled.isError).toBe(false);
        } else if (closer === "replaced by the agent") {
          yield* call("delegate_task", askArgs("delegate_task"));
          expect((yield* onlyAsk).id).not.toBe(ask.id);
        } else if (closer === "started another way") {
          const other = { providerInstanceId: askedInstanceId, model: claudeModel };
          const started = yield* call("delegate_task", askArgs("delegate_task", other));
          expect(started.isError).toBe(false);
        } else if (closer === "stopped") {
          yield* asks.start;
          const [run] = (yield* orchestrator.getThreadProjection(parentThreadId)).runs;
          yield* afterAsksChange(
            orchestrator.dispatch({ ...thread, type: "run.interrupt", runId: run!.id }),
          );
        } else if (closer === "archived") {
          yield* orchestrator.dispatch({ ...thread, type: "thread.archive" });
        } else if (closer === "deleted") {
          yield* orchestrator.dispatch({ ...thread, type: "thread.delete" });
        } else {
          setCase({ spareRemoved: true });
        }
        expect((yield* asks.open).map((open) => open.id)).not.toContain(ask.id);
        expect(yield* asks.answer(ask.id, true, null)).toBe(false);
        if (closer === "without its account")
          expect((yield* parentTexts).join("\n")).toContain("That account was removed");
      }),
    ),
  );

  it.live.each(["delegate_task", "create_threads"] as const)(
    "%s: a refused session start is asked, and Allow runs it once",
    (tool) =>
      runAccountCase(refusedAtStart, ({ call, starts }) =>
        Effect.gen(function* () {
          const asks = yield* AccountAsks.AccountAsks;
          yield* call(tool, askArgs(tool));
          const [childThreadId] = yield* startedThreads;
          const failed = yield* newestRun(childThreadId!, "failed");
          expect(JSON.stringify(failed.turnItems)).toContain("The person has been asked");
          const ask = yield* onlyAsk;
          expect(ask.threadId).toBe(tool === "delegate_task" ? parentThreadId : childThreadId);
          expect(yield* Queue.size(starts)).toBe(0);
          expect(yield* asks.answer(ask.id, true, null)).toBe(true);
          expect(yield* Queue.take(starts)).toBe(spareInstanceId);
          const child = yield* newestRun(childThreadId!, "running");
          expect(child.runs.map((run) => [run.providerInstanceId, run.status])).toEqual([
            [spareInstanceId, "failed"],
            [spareInstanceId, "running"],
          ]);
          expect(yield* Queue.size(starts)).toBe(0);
          expect(yield* askStates).toEqual(["done"]);
          expect((yield* parentTexts).join("\n")).toContain("running again in thread");
        }),
      ),
  );

  it.live("No on a refused new chat tells whoever asked for it, and asks nothing again", () =>
    runAccountCase(refusedAtStart, ({ call }) =>
      Effect.gen(function* () {
        const asks = yield* AccountAsks.AccountAsks;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* call("create_threads", askArgs("create_threads"));
        const [childThreadId] = yield* startedThreads;
        yield* newestRun(childThreadId!, "failed");
        const ask = yield* onlyAsk;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:again"),
          threadId: childThreadId!,
          messageId: MessageId.make("message:again"),
          text: "Any news?",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const again = yield* newestRun(childThreadId!, "failed");
        expect(JSON.stringify(again)).toContain("send this one again");
        expect((yield* onlyAsk).id).toBe(ask.id);

        expect(yield* asks.answer(ask.id, false, null)).toBe(true);
        expect((yield* parentTexts).join("\n")).toContain("said no to");
        expect((yield* orchestrator.getThreadProjection(childThreadId!)).runs).toHaveLength(2);
        expect(yield* askStates).toEqual(["done"]);
      }),
    ),
  );

  it.live("a card goes when its chat has since run another way", () =>
    runAccountCase(refusedAtStart, ({ call }) =>
      Effect.gen(function* () {
        const asks = yield* AccountAsks.AccountAsks;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* call("create_threads", askArgs("create_threads"));
        const [childThreadId] = yield* startedThreads;
        yield* newestRun(childThreadId!, "failed");
        const ask = yield* onlyAsk;
        const person = { createdBy: "user", creationSource: "web" } as const;
        yield* orchestrator.dispatch({
          type: "thread.account-choice.set",
          createdBy: "user",
          commandId: CommandId.make("command:other-pick"),
          threadId: childThreadId!,
          choice: { _tag: "picked", accountKey: askedKey },
        });
        yield* orchestrator.dispatch({
          ...person,
          type: "message.dispatch",
          commandId: CommandId.make("command:other-way"),
          threadId: childThreadId!,
          messageId: MessageId.make("message:other-way"),
          text: "Use my own instead.",
          attachments: [],
          modelSelection: { instanceId: askedInstanceId, model: claudeModel },
          dispatchMode: { type: "start_immediately" },
        });
        yield* newestRun(childThreadId!, "running");
        expect(yield* asks.answer(ask.id, true, null)).toBe(false);
        expect(yield* askStates).toEqual(["closed"]);
      }),
    ),
  );

  it.live.each([false, true])(
    "a pool move onto a refused account stays a plain refusal (account named: %s)",
    (byAccount) =>
      runAccountCase({ ...refusedAtStart, askedUsed: 100 }, ({ call }) =>
        Effect.gen(function* () {
          const target = {
            providerInstanceId: askedInstanceId,
            model: claudeModel,
            ...(byAccount && { account: askedInstanceId }),
          };
          yield* call("create_threads", askArgs("create_threads", target));
          const [childThreadId] = yield* startedThreads;
          yield* newestRun(childThreadId!, "failed");
          expect(yield* askStates).toEqual([]);
        }),
      ),
  );
});

describe("a full account in a pool hands over with no card and no wait", () => {
  const pooled: AccountCase = {
    name: "pooled",
    sessions: true,
    used: askedInstanceId,
    notice: undefined,
  };

  it.live("for a chat's own turn", () =>
    runAccountCase(pooled, ({ setCase }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        setCase({ spareUsed: 100 });
        const threadId = ThreadId.make("thread:accounts:own");
        const modelSelection = { instanceId: spareInstanceId, model: claudeModel };
        const person = { createdBy: "user", creationSource: "web" } as const;
        const parent = (yield* orchestrator.getThreadProjection(parentThreadId)).thread;
        yield* orchestrator.dispatch({
          ...person,
          type: "thread.create",
          commandId: CommandId.make("command:own:create"),
          threadId,
          projectId,
          title: "Own",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: parent.worktreePath,
        });
        yield* orchestrator.dispatch({
          ...person,
          type: "message.dispatch",
          commandId: CommandId.make("command:own:send"),
          threadId,
          messageId: MessageId.make("message:own"),
          text: "Go on.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const own = yield* newestRun(threadId, "running");
        expect(own.runs.map((run) => run.providerInstanceId)).toEqual([askedInstanceId]);
        expect(yield* askStates).toEqual([]);
      }),
    ),
  );

  it.live("for a helper", () =>
    runAccountCase(pooled, ({ call, setCase }) =>
      Effect.gen(function* () {
        setCase({ spareUsed: 100 });
        const target = { providerInstanceId: spareInstanceId, model: claudeModel };
        yield* call("delegate_task", askArgs("delegate_task", target));
        const [childThreadId] = yield* startedThreads;
        const child = yield* newestRun(childThreadId!, "running");
        expect(child.runs.map((run) => run.providerInstanceId)).toEqual([askedInstanceId]);
        expect(yield* askStates).toEqual([]);
      }),
    ),
  );

  it.live("for a chat resumed after a restart", () =>
    runAccountCase(pooled, ({ setCase, starts }) =>
      Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        setCase({ spareUsed: 100 });
        // The restart holds the turn the provider may not have taken until it is resumed.
        yield* recovery.reconcile("startup");
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("command:accounts:resume"),
          threadId: parentThreadId,
        });
        expect(yield* Queue.take(starts)).toBe(askedInstanceId);
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(parent.runs.map((run) => run.providerInstanceId)).toEqual([askedInstanceId]);
        expect(yield* askStates).toEqual([]);
      }),
    ),
  );
});

const askedAndMoved = (reason: string) =>
  `Asked for ${askedInstanceId}, but the account pool picked ${spareInstanceId}: ${askedInstanceId} ${reason}.`;

const accountCases: ReadonlyArray<AccountCase> = [
  { name: "a usable account", used: askedInstanceId, notice: undefined },
  {
    name: "an account at its limit",
    askedUsed: 100,
    used: spareInstanceId,
    notice: askedAndMoved("is at its usage limit"),
  },
  {
    name: "an account down to its kept usage",
    askedUsed: 99,
    used: spareInstanceId,
    notice: askedAndMoved("has only the usage its pool keeps in reserve"),
  },
  {
    name: "a signed-out account",
    asked: "signedOut",
    used: spareInstanceId,
    notice: askedAndMoved("is not signed in"),
  },
  {
    name: "an account whose sign-in is not checked",
    asked: "unknown",
    used: spareInstanceId,
    notice: askedAndMoved("has not had its sign-in checked yet"),
  },
  {
    name: "an account signed in as another",
    asked: "mismatch",
    used: spareInstanceId,
    notice: askedAndMoved("is signed in as a different account"),
  },
  {
    name: "a pool with every account at its limit",
    askedUsed: 100,
    spareUsed: 100,
    used: askedInstanceId,
    notice: `Asked for ${askedInstanceId}; the run is on ${askedInstanceId} but waiting to start: ${askedInstanceId} is at its usage limit.`,
  },
  {
    name: "an account at its limit, also named as `account`",
    askedUsed: 100,
    byAccount: true,
    used: spareInstanceId,
    notice: askedAndMoved("is at its usage limit"),
  },
  {
    name: "an account at its limit, with the pool named too",
    askedUsed: 100,
    byPool: true,
    used: spareInstanceId,
    notice: askedAndMoved("is at its usage limit"),
  },
  { name: "no account pools", withoutPlanner: true, used: askedInstanceId, notice: undefined },
];

const localAccountNoticeCases = Object.entries(THREAD_ORIGINS).flatMap(
  ([origin, { tellsOtherAccount, tool }]) =>
    tellsOtherAccount === true && (tool === "delegate_task" || tool === "create_threads")
      ? accountCases.map((entry) => ({ origin, tool, entry, name: entry.name }))
      : [],
);

it("covers every origin that promises an account notice here or in the linked table", () => {
  const localOrigins = new Set(localAccountNoticeCases.map(({ origin }) => origin));
  const linkedOnly = Object.entries(THREAD_ORIGINS).filter(
    ([origin, { tellsOtherAccount }]) => tellsOtherAccount === true && !localOrigins.has(origin),
  );
  expect(linkedOnly.map(([origin, { tool }]) => [origin, tool])).toEqual([
    ["agent-launch", "t3_thread_launch"],
  ]);
  expect(
    McpToolAccess.takesLinkedEnvironment(ProjectToolkit.tools.t3_thread_launch),
    "agent-launch",
  ).toBe(true);
});

it.live.each(localAccountNoticeCases)(
  "$tool says where the child runs for $name",
  ({ entry, tool }) => runAccountCase(entry, tool),
);

describe("a personal chat and a company account", () => {
  it.live.each(["delegate_task", "create_threads"] as const)(
    "%s ends the run once when the pool moves it to the company Backup",
    (tool) =>
      runAccountCase(
        { name: "backup", refuses: true, askedUsed: 100, used: spareInstanceId, notice: undefined },
        tool,
      ),
  );

  it.live("ends a fresh handoff's run once", () =>
    runAccountCase(
      { name: "handoff", refuses: true, used: spareInstanceId, notice: undefined },
      "fresh_handoff",
    ),
  );
});
