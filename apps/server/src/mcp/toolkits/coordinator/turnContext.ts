import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorError } from "@t3tools/contracts/coordinator";
import {
  COORDINATOR_APP_CONTEXT_KEY,
  COORDINATOR_MANDATE_CONTEXT_KEY,
  COORDINATOR_WAITING_CONTEXT_KEY,
  RUCODE_FLAG_INSTRUCTION,
  RUCODE_FLAG_RESERVE_BYTES,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ChiefTurnContext from "../../../chief/ChiefTurnContext.ts";
import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";

type ContextEntries = ReadonlyArray<{ readonly key: string; readonly text: string }>;

interface TurnContextHolder {
  provider: (
    threadId: ThreadId,
    prompt: ChiefTurnContext.TurnPrompt,
  ) => Effect.Effect<ContextEntries, CoordinatorError>;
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
  prompt: ChiefTurnContext.TurnPrompt,
): Effect.fn.Return<ContextEntries> {
  const holder = yield* CoordinatorTurnContext;
  return yield* holder
    .provider(threadId, prompt)
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to read the coordinator turn context.", { cause }).pipe(
          Effect.as([] as ContextEntries),
        ),
      ),
    );
});

const providerFor =
  (
    service: CoordinatorService.CoordinatorService["Service"],
    chief: Effect.Success<typeof ChiefTurnContext.make>,
  ): TurnContextHolder["provider"] =>
  (threadId, prompt) =>
    Effect.gen(function* () {
      const chiefEntries = chief === null ? null : yield* chief.entriesFor(threadId, prompt);
      if (chiefEntries !== null) return chiefEntries;
      const hasChief =
        chief !== null && (yield* service.isCoordinatorThread(threadId)) && (yield* chief.hasChief);
      const turnContext = yield* service.turnContextFor(threadId, { hasChief });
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
          ...(turnContext.waiting === undefined
            ? []
            : [
                {
                  key: COORDINATOR_WAITING_CONTEXT_KEY,
                  text: coordinatorContextText(turnContext.waiting),
                },
              ]),
        ];
      }
      // The friction line is reserved before the cut so it is never the part dropped.
      const body = coordinatorContextText(turnContext.text, RUCODE_FLAG_RESERVE_BYTES);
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
    const chief = yield* ChiefTurnContext.make;
    const holder = yield* CoordinatorTurnContext;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        holder.provider = providerFor(service.value, chief);
      }),
      () =>
        Effect.sync(() => {
          holder.provider = noEntries;
        }),
    );
  }),
);
