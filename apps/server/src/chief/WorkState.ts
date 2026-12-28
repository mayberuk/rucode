import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { WorkState } from "./services.ts";

export const layer = Layer.succeed(WorkState, {
  read: Effect.fn("WorkState.read")(() => Effect.succeed([])),
  changes: Stream.empty,
});
