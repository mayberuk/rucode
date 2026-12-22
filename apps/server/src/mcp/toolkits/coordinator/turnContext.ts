import type { CoordinatorError, ThreadId } from "@t3tools/contracts";
import {
  COORDINATOR_APP_CONTEXT_KEY,
  COORDINATOR_MANDATE_CONTEXT_KEY,
  RUCODE_FLAG_INSTRUCTION,
  byteLength,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";

type ContextEntries = ReadonlyArray<{ readonly key: string; readonly text: string }>;

interface TurnContextHolder {
  provider: (threadId: ThreadId) => Effect.Effect<ContextEntries, CoordinatorError>;
}

const noEntries = (): Effect.Effect<ContextEntries> => Effect.succeed([]);

// A holder instead of a service dependency: the coordinator service is built above the run
// execution service, so the run execution service cannot require it.
export class CoordinatorTurnContext extends Context.Reference<TurnContextHolder>(
  "t3/mcp/toolkits/coordinator/CoordinatorTurnContext",
  { defaultValue: () => ({ provider: noEntries }) },
) {}

/** Never fails: a coordinator fault must not stop a turn from starting. */
export const forProvider = Effect.fn("CoordinatorTurnContext.forProvider")(function* (
  threadId: ThreadId,
): Effect.fn.Return<ContextEntries> {
  const holder = yield* CoordinatorTurnContext;
  return yield* holder
    .provider(threadId)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to read the coordinator turn context.", { cause }).pipe(
          Effect.as([] as ContextEntries),
        ),
      ),
    );
});

const providerFor =
  (service: CoordinatorService.CoordinatorService["Service"]): TurnContextHolder["provider"] =>
  (threadId) =>
    Effect.gen(function* () {
      const turnContext = yield* service.turnContextFor(threadId);
      if (turnContext === null) return [];
      if (turnContext.overseer === null) {
        return [
          { key: COORDINATOR_APP_CONTEXT_KEY, text: coordinatorContextText(turnContext.text) },
          ...(turnContext.mandate === undefined
            ? []
            : [
                {
                  key: COORDINATOR_MANDATE_CONTEXT_KEY,
                  text: coordinatorContextText(turnContext.mandate),
                },
              ]),
        ];
      }
      // The friction line is reserved before the cut so it is never the part dropped.
      const body = coordinatorContextText(
        turnContext.text,
        byteLength(RUCODE_FLAG_INSTRUCTION) + 1,
      );
      return [{ key: COORDINATOR_APP_CONTEXT_KEY, text: `${body}\n${RUCODE_FLAG_INSTRUCTION}` }];
    });

/**
 * Installs nothing when the coordinator service is absent.
 * @public
 */
export const layerInstall = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* Effect.serviceOption(CoordinatorService.CoordinatorService);
    if (Option.isNone(service)) return;
    const holder = yield* CoordinatorTurnContext;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        holder.provider = providerFor(service.value);
      }),
      () =>
        Effect.sync(() => {
          holder.provider = noEntries;
        }),
    );
  }),
);
