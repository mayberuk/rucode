import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadRecap from "./ThreadRecapService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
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
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("a recap must never open a provider session"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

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

/** Creates a thread holding `count` alternating user/assistant messages, the first from the user. */
function seedThread(input: {
  readonly thread: string;
  readonly count: number;
  readonly streaming?: boolean;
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
        ...Array.from({ length: input.count }, (_, index) => {
          const id = messageId(index);
          const createdAt = DateTime.add(now, { seconds: index });
          return {
            id: EventId.make(`${id}:updated`),
            type: "message.updated" as const,
            threadId,
            runId,
            occurredAt: createdAt,
            payload: {
              id,
              threadId,
              runId,
              nodeId: null,
              role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
              text: `Message ${index}`,
              attachments: [],
              streaming: input.streaming ?? false,
              createdBy: "user" as const,
              creationSource: "web" as const,
              createdAt,
              updatedAt: createdAt,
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
    "recaps a long thread from at most 40 messages without touching the thread or its provider",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const threadId = yield* seedThread({ thread: "thread:long", count: 45 });
        const threads = yield* ThreadManagement.ThreadManagementService;
        const before = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
        const service = yield* ThreadRecap.ThreadRecapService;

        const result = yield* service.generate({ threadId });

        assert.strictEqual(harness.generateThreadRecap.mock.calls.length, 1);
        const sent = harness.generateThreadRecap.mock.calls[0]?.[0];
        assert.strictEqual(sent?.includedMessageCount, 40);
        assert.strictEqual(sent?.totalMessageCount, 45);
        assert.strictEqual(sent?.cwd, "/repo");
        assert.strictEqual(sent?.projectTitle, "Acme");
        assert.include(sent?.context ?? "", "Message 0");
        assert.include(sent?.context ?? "", "Message 6");
        assert.include(sent?.context ?? "", "Message 44");
        assert.notInclude(sent?.context ?? "", "Message 5");
        assert.deepStrictEqual(result, {
          ...recap,
          newestMessageId: "thread:long:message:44",
          includedMessageCount: 40,
          totalMessageCount: 45,
          modelSelection: yield* configuredTextGenerationModel,
          generatedAt: "1970-01-01T00:00:00.000Z",
        });

        assert.deepStrictEqual(harness.dispatched, []);
        const after = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
        assert.deepStrictEqual(after, before);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "refuses a thread whose only messages are still streaming without calling a model",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const threadId = yield* seedThread({
          thread: "thread:streaming",
          count: 2,
          streaming: true,
        });
        const service = yield* ThreadRecap.ThreadRecapService;

        const error = yield* Effect.flip(service.generate({ threadId }));

        assert.strictEqual(error._tag, "ThreadRecapError");
        assert.strictEqual(error.reason, "no-messages");
        assert.strictEqual(harness.generateThreadRecap.mock.calls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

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
