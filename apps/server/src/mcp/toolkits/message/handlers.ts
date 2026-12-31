import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ChiefWakes } from "../../../chief/services.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input, runId) =>
    Effect.gen(function* () {
      const { thread } = yield* Invocation.McpInvocationContext;
      const wakes = yield* Effect.serviceOption(ChiefWakes);
      if (thread && runId && Option.isSome(wakes)) {
        const result = yield* wakes.value
          .notice({ threadId: thread.threadId, runId, text: input.message })
          .pipe(Effect.orElseSucceed(() => ({ shown: true }) as const));
        if (!result.shown) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: result.reason,
          });
        }
      }
      return { sentMessage: input.message, message: "Shown to the user. Don't repeat it." };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
