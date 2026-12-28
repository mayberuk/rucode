import * as Layer from "effect/Layer";

import * as ToolCallGate from "../orchestration-v2/ToolCallGate.ts";
import { ChiefTurn, notAvailable } from "./services.ts";

export const layer = Layer.succeed(ChiefTurn, {
  beforeTool: ToolCallGate.defaultGate.check,
  handedOn: notAvailable,
  finished: notAvailable,
});

export const toolGateLayer = Layer.succeed(ToolCallGate.ToolCallGate, ToolCallGate.defaultGate);
