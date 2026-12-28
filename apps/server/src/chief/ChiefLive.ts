import * as Layer from "effect/Layer";

import * as DriverBudgets from "../coordinator/DriverBudgets.ts";
import * as StopSwitch from "../coordinator/StopSwitch.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as PlanCheck from "../planCheck/PlanCheck.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefDirectory from "./ChiefDirectory.ts";
import * as ChiefNotify from "./ChiefNotify.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as ChiefService from "./ChiefService.ts";
import * as ChiefSettings from "./ChiefSettings.ts";
import * as ChiefTurn from "./ChiefTurn.ts";
import * as ChiefWatch from "./ChiefWatch.ts";
import * as WorkState from "./WorkState.ts";

export const layerCoordinatorInputs = Layer.merge(DriverBudgets.layer, StopSwitch.layer).pipe(
  Layer.provideMerge(CoordinatorStore.layer),
);

export const layerChief = ChiefWatch.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(ChiefNotify.layer, ChiefSettings.layer, ChiefTurn.layer)),
  Layer.provideMerge(ChiefService.layer),
  Layer.provideMerge(ChiefCards.layer),
  Layer.provideMerge(Layer.mergeAll(WorkState.layer, PlanCheck.layer, ChiefDirectory.layer)),
  Layer.provideMerge(ChiefRecords.layer),
  Layer.provideMerge(layerCoordinatorInputs),
);
