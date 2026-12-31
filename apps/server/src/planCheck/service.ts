import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefError } from "@t3tools/contracts/chief";
import type { PlanCheckState, PlanStartInput, PlanStopInput } from "@t3tools/contracts/planCheck";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export class PlanCheck extends Context.Service<
  PlanCheck,
  {
    readonly state: (threadId: ThreadId) => Stream.Stream<PlanCheckState | null, ChiefError>;
    readonly start: (input: PlanStartInput) => Effect.Effect<PlanCheckState, ChiefError>;
    readonly stop: (input: PlanStopInput) => Effect.Effect<PlanCheckState, ChiefError>;
  }
>()("t3/planCheck/service/PlanCheck") {}
