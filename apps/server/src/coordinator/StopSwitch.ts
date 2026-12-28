import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { StopSwitch, notAvailable } from "../chief/services.ts";

export const unavailable = StopSwitch.of({
  state: Effect.succeed("on"),
  set: notAvailable,
  mayStart: Effect.succeed({ allowed: true }),
});

export const layer = Layer.succeed(StopSwitch, unavailable);
