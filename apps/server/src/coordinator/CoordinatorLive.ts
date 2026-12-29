import * as Layer from "effect/Layer";

import * as DispatchInstructions from "../dispatchInstruction/DispatchInstructions.ts";
import * as StopSwitch from "./StopSwitch.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as PluginThreadIndex from "../pluginCards/core/PluginThreadIndex.ts";
import * as WorkReading from "../promises/WorkReading.ts";
import * as AgentMessageGate from "./AgentMessageGate.ts";
import { layer as callsLayer } from "./CoordinatorCalls.ts";
import { layer as directoryLayer } from "./CoordinatorDirectory.ts";
import { layer as grantLayer } from "./CoordinatorGrant.ts";
import { layer as registryLayer } from "./CoordinatorRegistry.ts";
import * as CoordinatorService from "./CoordinatorService.ts";
import { layer as ingestLayer } from "./DispatchFeedIngest.ts";
import { layer as evidenceLayer } from "./EvidenceHelper.ts";
import * as HardRules from "./HardRules.ts";
import * as LauncherTidying from "./LauncherTidying.ts";
import { layer as ordersLayer } from "./StandingOrders.ts";
import * as PeerStatusForward from "./PeerStatusForward.ts";
import * as ThreadCoordination from "./ThreadCoordination.ts";
import * as ThreadHygiene from "./ThreadHygiene.ts";
import { layer as rulesLayer } from "./WakeRules.ts";
import {
  cacheWindowLayer,
  deliveryLayer,
  personActivityLayer,
  layer as schedulerLayer,
} from "./WakeScheduler.ts";

const peerClient = PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer));
const directory = directoryLayer.pipe(Layer.provideMerge(peerClient));

const readings = CoordinatorService.readsLayer.pipe(
  Layer.provideMerge(CoordinatorService.inputsLayer),
);

export const grantLive = grantLayer.pipe(
  Layer.provideMerge(registryLayer),
  Layer.provide(peerClient),
);

const dependents = Layer.mergeAll(
  callsLayer,
  ordersLayer,
  ingestLayer.pipe(Layer.provide(PluginThreadIndex.layer)),
  evidenceLayer,
).pipe(Layer.provideMerge(grantLive));

const foundation = Layer.mergeAll(dependents, deliveryLayer, cacheWindowLayer, personActivityLayer);

export const switchLive = StopSwitch.controlLayer.pipe(
  Layer.provide(DispatchInstructions.layer),
  Layer.provideMerge(schedulerLayer),
  Layer.provideMerge(StopSwitch.layer),
);

/** Everything the coordinator needs from the server, in one layer; the ingest and wake loops start with it. */
export const CoordinatorLive = Layer.mergeAll(
  CoordinatorService.layer,
  AgentMessageGate.layerInstall,
  HardRules.layerInstall,
).pipe(
  Layer.provideMerge(PeerStatusForward.layer.pipe(Layer.provide(peerClient))),
  Layer.provideMerge(rulesLayer),
  Layer.provideMerge(CoordinatorService.wakeInputsLayer),
  Layer.provideMerge(readings),
  Layer.provideMerge(switchLive),
  Layer.provideMerge(
    Layer.mergeAll(
      ThreadHygiene.layer,
      LauncherTidying.layer,
      ThreadCoordination.layer,
      WorkReading.layer,
    ),
  ),
  Layer.provideMerge(foundation),
  Layer.provideMerge(directory),
  Layer.provideMerge(CoordinatorStore.layer),
);
