import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ChiefNotify, notAvailable } from "./services.ts";

export const unavailable = ChiefNotify.of({
  subscribe: notAvailable,
  unsubscribe: notAvailable,
  publicKey: Effect.succeed({ publicKey: "" }),
});

export const layer = Layer.succeed(ChiefNotify, unavailable);
