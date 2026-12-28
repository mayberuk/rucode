import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { notAvailable } from "../chief/services.ts";
import { PlanCheck } from "./service.ts";

export const unavailable = PlanCheck.of({
  state: () => Stream.succeed(null),
  start: notAvailable,
  stop: notAvailable,
});

export const layer = Layer.succeed(PlanCheck, unavailable);
