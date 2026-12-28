import * as Layer from "effect/Layer";

import { ChiefSettings, notAvailable } from "./services.ts";

export const unavailable = ChiefSettings.of({
  change: notAvailable,
  apply: notAvailable,
  undo: notAvailable,
});

export const layer = Layer.succeed(ChiefSettings, unavailable);
