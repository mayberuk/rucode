import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";

export const OWN_ENVIRONMENT = EnvironmentId.make("environment-own");

export const stubEnvironment = {
  getEnvironmentId: Effect.succeed(OWN_ENVIRONMENT),
  getDescriptor: Effect.die("unused"),
};

export const decodeAnswer = <S extends Schema.Decoder<unknown>>(success: S, answer: object) =>
  Schema.decodeEffect(success)(answer).pipe(Effect.orDie);

// Fresh, so its database and settings are never the ones the test under it writes to.
const emptyPeerLinks = PeerLinks.layer.pipe(
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment)),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-coordinator-links-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.fresh,
  Layer.orDie,
);

/** What the grant needs to judge a named environment, where nothing is linked. */
export const noLinkedEnvironments = Layer.mergeAll(
  Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment),
  emptyPeerLinks,
  Layer.succeed(PeerMcpClient, {
    diagnose: () => Effect.die("unused"),
    call: () =>
      Effect.fail(
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "not linked" }),
      ),
  }),
);
