import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ChiefDirectory } from "./services.ts";

export const layer = Layer.succeed(ChiefDirectory, { find: Effect.succeed(null) });
