import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ThreadRecapError } from "@t3tools/contracts/threadRecap";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadRecap from "./ThreadRecapService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const projectId = ProjectId.make("project:thread-recap");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4-mini",
} as const;
const recap = {
  about: "Moving session storage to Postgres.",
  decided: ["Keep Redis for rate limits"],
  open: ["Backfill old sessions"],
  lastAsk: "Write the migration.",
  lastReply: "The migration adds a sessions table.",
};

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("a recap must never open a provider session"),
} as ProviderAdapter.ProviderAdapter["Service"];

const readyProvider = (instanceId: string, driver: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-27T00:00:00.000Z",
    availability: "available",
    models: [],
    slashCommands: [],
    skills: [],
  }) satisfies ServerProvider;
const codexProvider = readyProvider("codex", "codex");
const claudeProvider = readyProvider("claudeAgent", "claudeAgent");

type GenerateRecap = NonNullable<TextGeneration.TextGeneration["Service"]["generateThreadRecap"]>;

function makeHarness(
  options: {
    readonly generate?: GenerateRecap;
    readonly providers?: ReadonlyArray<ServerProvider>;
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-recap" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest({
    textGenerationModelSelection: modelSelection,
  });
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );
  const dispatched: Array<unknown> = [];
  const layerSpiedThreadManagement = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadManagement.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          dispatched.push(command);
          return threads.dispatch(command);
        },
      });
    }),
  ).pipe(Layer.provide(layerThreadManagement));
  const generateThreadRecap = vi.fn<GenerateRecap>(
    options.generate ?? (() => Effect.succeed(recap)),
  );
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: "Acme",
              workspaceRoot: "/repo",
              defaultModelSelection: modelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-06-20T00:00:00.000Z",
              updatedAt: "2026-06-20T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
  });
  const layerRecap = ThreadRecap.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSpiedThreadManagement,
        layerProjects,
        Layer.mock(TextGeneration.TextGeneration)({ generateThreadRecap }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers ?? [codexProvider]),
        }),
        layerServerSettings,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerThreadManagement,
      layerRecap,
      layerDatabase,
      layerServerSettings,
    ),
    generateThreadRecap,
    dispatched,
  };
}

const configuredTextGenerationModel = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  return (yield* settings.getSettings).textGenerationModelSelection;
});

function seedThread(input: {
  readonly thread: string;
  readonly count: number;
  readonly streaming?: boolean;
  readonly timelineOrder?: ReadonlyArray<number>;
  readonly messageOverrides?: Readonly<
    Record<
      number,
      Partial<Pick<OrchestrationV2ConversationMessage, "createdBy" | "streaming" | "text">> & {
        readonly createdSeconds?: number;
      }
    >
  >;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${input.thread}:create`),
      threadId,
      projectId,
      title: "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const now = yield* DateTime.now;
    const runId = RunId.make(`${input.thread}:run`);
    const providerThreadId = ProviderThreadId.make(`${input.thread}:provider`);
    const messageId = (index: number) =>
      MessageId.make(`${input.thread}:message:${String(index).padStart(2, "0")}`);
    const messages = Array.from({ length: input.count }, (_, index) => {
      const id = messageId(index);
      const override = input.messageOverrides?.[index];
      const createdAt = DateTime.add(now, { seconds: override?.createdSeconds ?? index });
      const updatedAt = DateTime.add(createdAt, { seconds: 1 });
      return {
        id: EventId.make(`${id}:updated`),
        type: "message.updated" as const,
        threadId,
        runId,
        occurredAt: updatedAt,
        payload: {
          id,
          threadId,
          runId,
          nodeId: null,
          role: index % 2 === 0 ? "user" : "assistant",
          text: override?.text ?? `Message ${index}`,
          attachments: [],
          streaming: override?.streaming ?? input.streaming ?? false,
          createdBy: override?.createdBy ?? "user",
          creationSource: "web",
          createdAt,
          updatedAt,
        } satisfies OrchestrationV2ConversationMessage,
      };
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${runId}:created`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: messageId(0),
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`${runId}:provider-thread`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        ...messages,
        ...(input.timelineOrder ?? []).map((index, ordinal) => {
          const message = messages[index];
          assert.isDefined(message);
          const { id, text, createdAt, updatedAt, role, streaming, createdBy, creationSource } =
            message.payload;
          return {
            id: EventId.make(`${id}:turn-item`),
            type: "turn-item.updated" as const,
            threadId,
            runId,
            occurredAt: updatedAt,
            payload: {
              id: TurnItemId.make(`${id}:item`),
              threadId,
              runId,
              nodeId: null,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed" as const,
              title: null,
              messageId: id,
              text,
              startedAt: createdAt,
              completedAt: updatedAt,
              updatedAt,
              ...(role === "user"
                ? {
                    type: "user_message" as const,
                    inputIntent: "turn_start" as const,
                    createdBy,
                    creationSource,
                    attachments: [],
                  }
                : { type: "assistant_message" as const, streaming }),
            },
          };
        }),
      ],
    });
    return threadId;
  });
}

describe("ThreadRecapService", () => {
  it.effect(
    "recaps the newest messages by creation time without touching the thread or its provider",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const threadId = yield* seedThread({
          thread: "thread:long",
          count: 47,
          timelineOrder: [
            0,
            ...Array.from({ length: 41 }, (_, index) => index + 2),
            44,
            43,
            45,
            46,
          ],
          messageOverrides: {
            43: { createdSeconds: 44 },
            44: { createdBy: "agent" },
            45: { streaming: true },
            46: { text: " \t" },
          },
        });
        const threads = yield* ThreadManagement.ThreadManagementService;
        const before = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
        assert.deepStrictEqual(
          before.messages.slice(-5).map(({ id }) => id),
          [44, 43, 45, 46, 1].map(
            (index) => `thread:long:message:${String(index).padStart(2, "0")}`,
          ),
        );
        assert.strictEqual(before.messages.at(-5)?.createdBy, "agent");
        const service = yield* ThreadRecap.ThreadRecapService;

        const result = yield* service.generate({ threadId });

        const expectedModel = yield* configuredTextGenerationModel;
        assert.deepStrictEqual(result, {
          ...recap,
          newestMessageId: "thread:long:message:43",
          newestMessageAt: "1970-01-01T00:00:44.000Z",
          includedMessageCount: 40,
          totalMessageCount: 45,
          modelSelection: expectedModel,
          generatedAt: "1970-01-01T00:00:00.000Z",
        });
        assert.deepStrictEqual(harness.generateThreadRecap.mock.calls, [
          [
            {
              cwd: "/repo",
              context: [
                "USER:\nMessage 0",
                "[5 earlier messages skipped]",
                ...Array.from(
                  { length: 37 },
                  (_, index) => `${index % 2 === 0 ? "USER" : "ASSISTANT"}:\nMessage ${index + 6}`,
                ),
                "ANOTHER AGENT:\nMessage 44",
                "ASSISTANT (LATEST REPLY):\nMessage 43",
              ].join("\n\n"),
              includedMessageCount: 40,
              totalMessageCount: 45,
              projectTitle: "Acme",
              projectId,
              modelSelection: expectedModel,
            },
          ],
        ]);
        assert.deepStrictEqual(harness.dispatched, []);
        const after = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
        assert.deepStrictEqual(after, before);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each([
    { name: "an empty thread", count: 0, streaming: false },
    { name: "a streaming-only thread", count: 2, streaming: true },
  ])("refuses $name without calling a model", ({ count, streaming }) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const threadId = yield* seedThread({
        thread: `thread:no-finished:${count}`,
        count,
        streaming,
      });
      const service = yield* ThreadRecap.ThreadRecapService;

      const error = yield* Effect.flip(service.generate({ threadId }));

      assert.deepStrictEqual(
        error,
        new ThreadRecapError({
          reason: "no-messages",
          detail: "This thread has no messages to recap yet.",
        }),
      );
      assert.strictEqual(harness.generateThreadRecap.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    {
      name: "Claude ready uses Haiku",
      providers: [codexProvider, claudeProvider],
      haiku: true,
    },
    {
      name: "Claude missing uses the text generation model",
      providers: [codexProvider],
      haiku: false,
    },
  ])("with no recap model set: $name", ({ providers, haiku }) => {
    const harness = makeHarness({ providers });
    return Effect.gen(function* () {
      const threadId = yield* seedThread({ thread: "thread:model", count: 2 });
      const service = yield* ThreadRecap.ThreadRecapService;
      const expected = haiku
        ? { instanceId: "claudeAgent", model: "claude-haiku-5-5" }
        : yield* configuredTextGenerationModel;

      const result = yield* service.generate({ threadId });

      assert.deepStrictEqual(
        harness.generateThreadRecap.mock.calls[0]?.[0].modelSelection,
        expected,
      );
      assert.deepStrictEqual(result.modelSelection, expected);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    {
      name: "a provider failure",
      detail: "Codex exited before writing a recap.",
      reason: "failed",
    },
    {
      name: "a provider that cannot write recaps",
      detail:
        "This model's provider cannot write thread recaps. Choose another model for thread recaps in Settings.",
      reason: "no-model",
    },
    {
      name: "no usable provider",
      detail:
        "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      reason: "no-model",
    },
  ])("reports $name as $reason with its detail", ({ detail, reason }) => {
    const harness = makeHarness({
      generate: () =>
        Effect.fail(new TextGenerationError({ operation: "generateThreadRecap", detail })),
    });
    return Effect.gen(function* () {
      const threadId = yield* seedThread({ thread: "thread:failure", count: 2 });
      const service = yield* ThreadRecap.ThreadRecapService;

      const error = yield* Effect.flip(service.generate({ threadId }));

      assert.strictEqual(error.reason, reason);
      assert.strictEqual(error.detail, detail);
      assert.deepStrictEqual(harness.dispatched, []);
    }).pipe(Effect.provide(harness.layer));
  });
});
