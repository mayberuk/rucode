import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeMessage, makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ChiefHold from "../chief/ChiefHold.ts";
import { unavailable } from "../chief/ChiefService.ts";
import { ChiefService } from "../chief/services.ts";
import { AgentMessageGate } from "../coordinator/AgentMessageGate.ts";
import { decodeAnswer } from "../coordinator/CoordinatorGrant.testkit.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";

const here = EnvironmentId.make("desk");
const there = EnvironmentId.make("box");
const chief = ThreadId.make("chief");
const tagging = ThreadId.make("tagging");
const instanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run:mcp-test");
const now = DateTime.makeUnsafe(0);
const clientInfo = { name: "test", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo,
  protocolVersion: "2025-06-18",
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const tools = Toolkit.make(
  OrchestratorToolkit.tools.t3_thread_send,
  AttachmentToolkit.tools.t3_thread_send_attachments,
  ProjectToolkit.tools.t3_thread_launch,
  OrchestratorToolkit.tools.create_threads,
);
const support = Layer.mergeAll(OrchestratorMcpService.layer, DocumentText.layer, Store.layer).pipe(
  Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "chief-awaits" })),
);

const setup = Effect.gen(function* () {
  const store = yield* Store.CoordinatorStore;
  const control = {
    caller: chief,
    origin: "typed" as "typed" | "agent" | "answer",
    helper: false,
    full: false,
    timeout: false,
  };
  const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
  const read = (id: string) =>
    store.getRecord("chief-awaited", id).pipe(Effect.map(Option.getOrNull), Effect.orDie);
  const seen: Array<[string, string | null]> = [];
  const sent = (threadId: ThreadId) => ({
    threadId,
    messageId: MessageId.make("sent"),
    runId,
    status: "running" as const,
    delivery: "started" as const,
  });
  const local = (threadId: ThreadId) =>
    read(`desk:${threadId}`).pipe(
      Effect.map((mark) => {
        seen.push([threadId, mark?.status ?? null]);
        return sent(threadId);
      }),
    );
  const handlers = McpToolAccess.toLayer(tools, {
    t3_thread_send: McpToolAccess.writesThreads(
      (input: Tool.Parameters<typeof tools.tools.t3_thread_send>) => [input.threadId],
      (input) => local(input.threadId),
    ),
    t3_thread_send_attachments: McpToolAccess.writesThreads(
      (input: Tool.Parameters<typeof tools.tools.t3_thread_send_attachments>) => [input.threadId],
      (input) => local(input.threadId ?? chief),
    ),
    t3_thread_launch: McpToolAccess.startsThreads(
      (input: Tool.Parameters<typeof tools.tools.t3_thread_launch>) => input,
      () =>
        Effect.succeed({
          threadId: ThreadId.make("launched"),
          projectId: ProjectId.make("project"),
          modelSelection: { instanceId, model: "gpt-5" },
          runId,
          status: "running" as const,
        }),
      "stamped",
    ),
    create_threads: McpToolAccess.actsAsCaller(({ threads }) =>
      Effect.succeed({
        threads: threads.map((_, i) => ({
          threadId: ThreadId.make(`created-${i}`),
          title: "Build",
          providerInstanceId: instanceId,
          model: "gpt-5",
          status: "running" as const,
          runId,
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
        })),
      }),
    ),
  });
  const threads = yield* Threads.ThreadManagementService;
  const layer = Layer.merge(
    ChiefHold.layer,
    McpHttpServer.toolkitRegistration(tools, handlers),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(PeerForwarding.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(AgentMessageGate, {
          chief: null,
          batch: () => Effect.succeed(null),
          coordinates: () => Effect.succeed(false),
          copies: {
            notes: ({ threadId, chief: to, text }) =>
              Effect.sync(() => {
                if (threadId !== tagging || to.threadId !== chief || notes.length > 0) return null;
                notes.push({ threadId, text });
                return MessageId.make("tagged");
              }),
          },
        }),
        Layer.succeed(ChiefService, {
          ...unavailable,
          current: Effect.succeed({ threadId: chief, environmentId: here, on: true }),
        }),
        Layer.succeed(Store.CoordinatorStore, {
          ...store,
          putRecord: (record) =>
            control.full
              ? Effect.fail(new PersistenceSqlError({ operation: "write mark" }))
              : store.putRecord(record),
        }),
        Layer.succeed(Threads.ThreadManagementService, {
          ...threads,
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          getThreadRecords: (id) => {
            const messageId = MessageId.make(
              control.origin === "answer" ? "chief-tell:chief:reply-for-person:1" : "prompt",
            );
            return Effect.succeed({
              ...idleThreadProjection(liveThreadShell(id)),
              runs: [makeRun(id, runId, now, { status: "running", userMessageId: messageId })],
              messages: [
                makeMessage(id, messageId, now, {
                  role: "user",
                  createdBy: control.origin === "typed" ? "user" : "agent",
                  runId,
                }),
              ],
            });
          },
        }),
        Layer.succeed(PeerMcpClient, {
          diagnose: () => Effect.die("unused"),
          call: (input) =>
            Effect.gen(function* () {
              expect(input.tool).toBe("t3_thread_send");
              expect(input.environmentId).toBe(there);
              const target = ThreadId.make(String(input.arguments.threadId));
              seen.push([target, (yield* read(`box:${target}`))?.status ?? null]);
              if (control.timeout)
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked machine timed out.",
                });
              return yield* decodeAnswer(input.success, sent(target));
            }),
        }),
      ),
    ),
  );
  const context = yield* Layer.build(layer);
  const server = Context.get(context, McpServer.McpServer);
  const call = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext, {
        environmentId: here,
        requestNamespace: "provider-session",
        thread: {
          threadId: control.caller,
          providerSessionId: "session",
          providerInstanceId: instanceId,
          subagent: control.helper,
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideContext(context),
    );
  return { call, read, control, seen, notes };
});

it.effect(
  "marks both sends before dispatch, including a timeout, and marks every returned launch",
  () =>
    Effect.gen(function* () {
      const { call, read, control, seen } = yield* setup;
      const message = "Look into the failure.";
      const sent = yield* call("t3_thread_send", { threadId: "local", message });
      expect(sent).toMatchObject({ isError: false, structuredContent: { threadId: "local" } });
      yield* call("t3_thread_send", { threadId: "remote", environmentId: there, message });
      control.timeout = true;
      const failed = yield* call("t3_thread_send", {
        threadId: "timeout",
        environmentId: there,
        message,
      });
      expect(failed.isError).toBe(true);
      control.helper = true;
      yield* call("t3_thread_send_attachments", {
        threadId: "image",
        message,
        attachments: [
          { type: "image", id: "png", name: "test.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      control.helper = false;
      yield* call("t3_thread_launch", { title: "Build", message });
      yield* call("create_threads", { threads: [{ prompt: "Build." }, { prompt: "Review." }] });
      expect(seen).toEqual([
        ["local", "waiting"],
        ["remote", "waiting"],
        ["timeout", "waiting"],
        ["image", "waiting"],
      ]);
      for (const id of [
        "desk:local",
        "box:remote",
        "box:timeout",
        "desk:image",
        "desk:launched",
        "desk:created-0",
        "desk:created-1",
      ]) {
        expect(yield* read(id)).toMatchObject({
          status: "waiting",
          body: { by: "person", noticeLeft: true, until: "1970-01-02T00:00:00.000Z" },
        });
      }
      expect(yield* read("desk:remote")).toBeNull();
    }).pipe(Effect.provide(support)),
);

it.effect.each(["agent", "answer"] as const)("only asking in an %s turn marks chats", (origin) =>
  Effect.gen(function* () {
    const { call, read, control } = yield* setup;
    control.origin = origin;
    yield* call("t3_thread_send", { threadId: "worker", message: "Thanks." });
    expect(yield* read("desk:worker")).toBeNull();
    yield* call("t3_thread_send", { threadId: "worker", message: "Ready?" });
    yield* call("create_threads", {
      threads: [{ prompt: "Build." }, { prompt: "Please confirm." }],
    });
    for (const id of ["desk:worker", "desk:created-0", "desk:created-1"])
      expect(yield* read(id)).toMatchObject({
        status: "waiting",
        body: { by: "chief", noticeLeft: false },
      });
  }).pipe(Effect.provide(support)),
);

it.effect("another caller cannot mark a chat and a failed mark cannot stop the send", () =>
  Effect.gen(function* () {
    const { call, control, seen, read } = yield* setup;
    control.caller = ThreadId.make("another");
    yield* call("t3_thread_send", { threadId: "worker", message: "Ready?" });
    control.caller = chief;
    control.full = true;
    const sent = yield* call("t3_thread_send", { threadId: "worker", message: "Ready?" });
    expect(sent.isError).toBe(false);
    expect(seen).toEqual([
      ["worker", null],
      ["worker", null],
    ]);
    expect(yield* read("desk:worker")).toBeNull();
  }).pipe(Effect.provide(support)),
);

it.effect("a chat's first send to a tagged Chief is kept as notes, and later ones go out", () =>
  Effect.gen(function* () {
    const { call, control, seen, notes } = yield* setup;
    control.caller = tagging;
    const send = (message: string) => call("t3_thread_send", { threadId: chief, message });
    expect(yield* send("The token expires on Friday.")).toMatchObject({
      structuredContent: { threadId: chief, messageId: "tagged", delivery: "batched" },
    });
    expect(notes).toEqual([{ threadId: tagging, text: "The token expires on Friday." }]);
    expect(seen).toEqual([]);
    yield* send("A separate report.");
    expect(seen).toEqual([[chief, null]]);
  }).pipe(Effect.provide(support)),
);
