import type { CoordinatorError, ThreadId } from "@t3tools/contracts";
import {
  COORDINATOR_APP_CONTEXT_KEY,
  COORDINATOR_ROLE_INSTRUCTIONS,
  RUCODE_FLAG_INSTRUCTION,
  byteLength,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CoordinatorService } from "../../../coordinator/CoordinatorService.ts";

interface CoordinatorContextEntry {
  readonly key: string;
  readonly text: string;
}

interface TurnContextHolder {
  provider: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<CoordinatorContextEntry>, CoordinatorError>;
}

const noEntries: TurnContextHolder["provider"] = () => Effect.succeed([]);

// RunExecutionService is built below the coordinator service and cannot require it, and a layer
// output is invisible to it at call time. The default holder is shared, so mutating it is how
// the coordinator toolkit's layer reaches the turn-start code.
export class CoordinatorTurnContext extends Context.Reference<TurnContextHolder>(
  "t3/mcp/toolkits/coordinator/CoordinatorTurnContext",
  { defaultValue: () => ({ provider: noEntries }) },
) {}

export const forProvider = Effect.fn("CoordinatorTurnContext.forProvider")(function* (
  threadId: ThreadId,
): Effect.fn.Return<ReadonlyArray<CoordinatorContextEntry>> {
  const holder = yield* CoordinatorTurnContext;
  return yield* holder
    .provider(threadId)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to read the coordinator turn context.", { cause }).pipe(
          Effect.as([] as ReadonlyArray<CoordinatorContextEntry>),
        ),
      ),
    );
});

const FLAG_LINE_RESERVE_BYTES = byteLength(RUCODE_FLAG_INSTRUCTION) + 1;

export const layerInstall = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* Effect.serviceOption(CoordinatorService);
    if (Option.isNone(service)) return;
    const coordinator = service.value;
    const holder = yield* CoordinatorTurnContext;

    const provider: TurnContextHolder["provider"] = Effect.fn("CoordinatorTurnContext.provider")(
      function* (threadId: ThreadId) {
        if (yield* coordinator.isCoordinatorThread(threadId)) {
          return [
            {
              key: COORDINATOR_APP_CONTEXT_KEY,
              text: coordinatorContextText(COORDINATOR_ROLE_INSTRUCTIONS),
            },
          ];
        }
        const turnContext = yield* coordinator.turnContextFor(threadId);
        if (turnContext === null) return [];
        return [
          {
            key: COORDINATOR_APP_CONTEXT_KEY,
            text: `${coordinatorContextText(turnContext.text, FLAG_LINE_RESERVE_BYTES)}\n${RUCODE_FLAG_INSTRUCTION}`,
          },
        ];
      },
    );

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        holder.provider = provider;
      }),
      () =>
        Effect.sync(() => {
          holder.provider = noEntries;
        }),
    );
  }),
);
