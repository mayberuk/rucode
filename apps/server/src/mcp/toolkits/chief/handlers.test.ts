import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ChiefCards from "../../../chief/ChiefCards.ts";
import * as Chief from "../../../chief/ChiefService.ts";
import * as ChiefSettings from "../../../chief/ChiefSettings.ts";
import * as WorkState from "../../../chief/WorkState.ts";
import { ChiefService } from "../../../chief/services.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { ToolCallGate } from "../../../orchestration-v2/ToolCallGate.ts";
import * as QuestionInbox from "../../../questions/QuestionInbox.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("here");
const threadId = ThreadId.make("chief");
const thread = {
  threadId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: "provider",
};
const local: McpInvocationScope = {
  environmentId,
  thread,
  chiefThreadId: threadId,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "chief",
};
const client = {
  sessionId: "linked",
  label: "Peer",
  access: "full-access" as const,
  linked: true,
  linkedEnvironmentId: EnvironmentId.make("there"),
};
const linked: McpInvocationScope = { ...local, thread: undefined, client };
const peerRef = { environmentId, kind: "thread", id: "driver" };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "chief-handlers", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chief-handlers", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const toolkit = McpHttpServer.layerChiefToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(Layer.mergeAll(WorkState.layer, ChiefCards.layer, ChiefSettings.layer)),
  Layer.provide(
    Layer.succeed(ChiefService, {
      ...Chief.unavailable,
      current: Effect.succeed({ environmentId, threadId, on: true }),
    }),
  ),
);

const call = (scope: McpInvocationScope, name: string, args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) => server.callTool({ name, arguments: args })).pipe(
    Effect.provideService(McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

it.effect("checks a RuCode tool once before it runs and skips Claude's already counted call", () =>
  Effect.gen(function* () {
    const checked: unknown[] = [];
    const input = { text: "Something", workspaceId: null };
    const gate = Layer.succeed(ToolCallGate, {
      gates: (id) => {
        expect(id).toBe(threadId);
        return Effect.succeed(true);
      },
      check: (request) => {
        checked.push(request);
        return Effect.succeed({ allow: false, reason: "Look-up limit" });
      },
    });
    yield* Effect.gen(function* () {
      const refused = yield* call(local, "chief_remember", input);
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([{ type: "text", text: "Look-up limit" }]);
      const claude = {
        ...local,
        thread: { ...thread, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
      };
      const allowed = yield* call(claude, "chief_overview", {});
      expect(allowed.structuredContent).toEqual({
        snapshot: {
          chiefThreadId: null,
          profile: null,
          cards: [],
          comingUp: [],
          done: [],
          finished: [],
          handedOn: [],
          memories: [],
        },
        coordinators: [],
      });
    }).pipe(Effect.provide(toolkit.pipe(Layer.provide(gate))));
    expect(checked).toEqual([
      {
        threadId,
        runId: "run:mcp-test",
        toolName: "chief_remember",
        toolInput: input,
        fromHelper: false,
      },
    ]);
  }),
);

it.effect.each(["gates", "check"] as const)("refuses a tool when %s fails", (stage) =>
  Effect.gen(function* () {
    const gate = Layer.succeed(ToolCallGate, {
      gates: (id) => {
        expect(id).toBe(threadId);
        return stage === "gates" ? Effect.fail("unavailable") : Effect.succeed(true);
      },
      check: (request) => {
        expect(stage).toBe("check");
        expect(request).toEqual({
          threadId,
          runId: "run:mcp-test",
          toolName: "chief_overview",
          toolInput: {},
          fromHelper: false,
        });
        return Effect.fail("unavailable");
      },
    });
    const refused = yield* call(local, "chief_overview", {}).pipe(
      Effect.provide(toolkit.pipe(Layer.provide(gate))),
    );
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([{ type: "text", text: "Tool access could not be checked." }]);
  }),
);

it.effect("refuses another chat even when its discovery scope claims the Chief role", () =>
  Effect.gen(function* () {
    for (const scope of [
      {
        ...local,
        thread: { ...thread, threadId: ThreadId.make("other") },
        chiefThreadId: ThreadId.make("other"),
      },
      { ...local, thread: { ...thread, subagent: true } },
      { ...local, environmentId: EnvironmentId.make("elsewhere") },
    ]) {
      const response = yield* call(scope, "chief_remember", {
        text: "Something",
        workspaceId: null,
      });
      expect(response.isError).toBe(true);
      const content = response.content[0];
      expect(content?.type === "text" && JSON.parse(content.text)).toMatchObject({
        code: "capability_denied",
        message: "Only Chief can use this tool.",
      });
    }
  }).pipe(Effect.provide(toolkit)),
);

it.effect("refuses Chief reminders from a restricted linked chat with the Chief-only message", () =>
  Effect.gen(function* () {
    const scope = { ...local, thread: { ...thread, threadId: ThreadId.make("linked-chat") } };
    const response = yield* call(scope, "chief_remind", {
      at: "2026-11-02T10:00:00.000Z",
      title: "Check alerts",
      workspaceId: null,
    });
    expect(response.isError).toBe(true);
    const block = response.content[0];
    expect(block?.type === "text" && JSON.parse(block.text)).toMatchObject({
      code: "capability_denied",
      message: "Only Chief can use this tool.",
    });
  }).pipe(
    Effect.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
      ...threads,
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
          linkOrigin: { sessionId: "linked", label: "Peer", access: "auto" },
        }),
    })),
    Effect.provide(Layer.merge(toolkit, McpToolAccessTestkit.liveThreadsLayer)),
  ),
);

it.effect("accepts linked work reads only from the server itself with full access", () =>
  Effect.gen(function* () {
    const input = { ref: peerRef };
    const allowed = yield* call(linked, "chief_work_state", input);
    expect(allowed.isError).not.toBe(true);
    expect(allowed.structuredContent).toEqual({ fingerprint: null });
    const denied: McpInvocationScope[] = [
      local,
      { ...linked, thread },
      {
        ...linked,
        client: {
          ...client,
          senderThread: { environmentId: client.linkedEnvironmentId, threadId, title: "Chief" },
        },
      },
      { ...linked, client: { ...client, linked: false } },
      { ...linked, client: { ...client, access: "read-only" } },
      { ...linked, client: { ...client, access: "auto" } },
      { ...linked, runtimeModeCeiling: "auto" },
      { ...linked, linkedEnvironments: false },
      {
        ...linked,
        client: { ...client, narrowedTo: { runtimeMode: "auto", interactionMode: "default" } },
      },
      {
        ...linked,
        client: { ...client, narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" } },
      },
    ];
    for (const scope of denied) {
      const result = yield* call(scope, "chief_work_state", input);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("capability_denied"),
      });
    }
  }).pipe(Effect.provide(toolkit)),
);

it.effect("binds the question to its sending link and the answer to the original server", () =>
  Effect.gen(function* () {
    const received: unknown[] = [];
    const answer = {
      by: "chief" as const,
      kind: "option" as const,
      optionKey: "wait",
      text: null,
      at: "2026-01-01T00:00:00.000Z",
    };
    const inbox = Layer.succeed(QuestionInbox.QuestionInbox, {
      state: Effect.die("unused"),
      changes: Stream.empty,
      older: Effect.succeed([]),
      refresh: Effect.void,
      showRefusals: () => Effect.void,
      holds: { read: Effect.die("unused"), changes: Stream.empty },
      chief: {
        receiveQuestion: (input) =>
          Effect.sync(() => {
            received.push(input);
          }),
        resolve: (input, from) =>
          Effect.sync(() => {
            received.push({ input, from });
            return answer;
          }),
        answerCoordinator: () => Effect.succeed(answer),
      },
    });
    const ref = { ...peerRef, environmentId: client.linkedEnvironmentId };
    const question = {
      ref,
      from: "Build",
      text: "Ship?",
      why: "Ready",
      options: [],
      irreversible: false,
    };
    yield* Effect.gen(function* () {
      expect((yield* call(linked, "chief_receive_question", question)).isError).not.toBe(true);
      expect(
        (yield* call(linked, "chief_receive_question", { ...question, ref: peerRef })).isError,
      ).toBe(true);
      expect((yield* call(linked, "chief_receive_answer", { ref, answer })).isError).toBe(true);
      const result = yield* call(linked, "chief_receive_answer", { ref: peerRef, answer });
      expect(result.structuredContent).toEqual({ answer });
      expect(received).toEqual([
        question,
        { input: { ref: peerRef, answer }, from: client.linkedEnvironmentId },
      ]);
    }).pipe(Effect.provide(toolkit.pipe(Layer.provide(inbox))));
  }),
);

it.effect("refuses every linked write when a chat calls it directly", () =>
  Effect.gen(function* () {
    const writes = [
      {
        name: "chief_receive_question",
        args: {
          ref: peerRef,
          from: "Build",
          text: "Start?",
          why: "Ready",
          options: [],
          irreversible: false,
        },
      },
      {
        name: "chief_receive_answer",
        args: {
          ref: peerRef,
          answer: {
            by: "person",
            kind: "typed",
            optionKey: null,
            text: "Yes",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      {
        name: "chief_apply_setting",
        args: { setting: "notify", valueJson: '"questions"', why: "Fewer interruptions" },
      },
    ];
    for (const { name, args } of writes) {
      for (const scope of [local, { ...linked, client: { ...client, access: "auto" as const } }]) {
        const result = yield* call(scope, name, args);
        expect(result.isError, name).toBe(true);
        const block = result.content[0];
        expect(block?.type === "text" && JSON.parse(block.text), name).toMatchObject({
          code: "capability_denied",
          message: "Only a linked server with full access can use this tool.",
        });
      }
      const accepted = yield* call(linked, name, args);
      const block = accepted.content[0];
      expect(block?.type === "text" && JSON.parse(block.text), name).toMatchObject({
        _tag: "ChiefError",
        reason: "not-available",
      });
    }
  }).pipe(Effect.provide(toolkit)),
);
