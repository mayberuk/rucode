import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { ChiefWakes } from "../../../chief/services.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const clientInfo = { name: "notice-test", version: "1" };
const protocolVersion = "2025-06-18";
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion,
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion, capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const chief = ThreadId.make("chief");
const refusal = "A short notice is at most 300 characters. Shorten it and send it again.";
const message = "x".repeat(301);
const toolkit = McpHttpServer.layerMessageToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
);

const send = Effect.fn("test.send")(function* (threadId: ThreadId) {
  const server = yield* McpServer.McpServer;
  return yield* server.callTool({ name: "send_to_user", arguments: { message } }).pipe(
    Effect.provideService(McpInvocationContext, {
      thread: {
        threadId,
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      environmentId: EnvironmentId.make("desk"),
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
      requestNamespace: "notices",
    }),
    Effect.provideService(McpSchema.McpServerClient, client),
  );
});

it.effect("passes the active run and complete text to Chief and shows only accepted notices", () =>
  Effect.gen(function* () {
    const result = yield* send(chief);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const block = result.content[0];
    expect(block?.type === "text" && JSON.parse(block.text)).toMatchObject({ message: refusal });
    expect((yield* send(ThreadId.make("other"))).structuredContent).toEqual({
      sentMessage: message,
      message: "Shown to the user. Don't repeat it.",
    });
  }).pipe(
    Effect.provide(toolkit),
    Effect.provideService(ChiefWakes, {
      notice: (input) => {
        expect(input.runId).toBe(RunId.make("run:mcp-test"));
        expect(input.text).toBe(message);
        return input.threadId === chief
          ? Effect.succeed({ shown: false, reason: refusal } as const)
          : Effect.succeed({ shown: true } as const);
      },
    }),
  ),
);

it.effect("still sends messages on a server without Chief", () =>
  Effect.gen(function* () {
    expect((yield* send(chief)).structuredContent).toMatchObject({ sentMessage: message });
  }).pipe(Effect.provide(toolkit)),
);
