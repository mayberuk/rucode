import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";

export const OWN_ENVIRONMENT = EnvironmentId.make("environment-own");

export const stubEnvironment = {
  getEnvironmentId: Effect.succeed(OWN_ENVIRONMENT),
  getDescriptor: Effect.die("unused"),
};

/** What the grant needs to judge a named environment, where nothing is linked. */
export const noLinkedEnvironments = Layer.mergeAll(
  Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment),
  Layer.mock(PeerLinks)({ get: () => Effect.succeedNone }),
  Layer.succeed(PeerMcpClient, {
    diagnose: () => Effect.die("unused"),
    call: () =>
      Effect.fail(
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "not linked" }),
      ),
  }),
);
