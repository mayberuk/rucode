import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorGrant } from "./CoordinatorGrant.ts";
import { stubEnvironment } from "./CoordinatorGrant.testkit.ts";
import { grantLive, switchLive } from "./CoordinatorLive.ts";
import { StopSwitch } from "../chief/services.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { cacheWindowLayer, deliveryLayer } from "./WakeScheduler.ts";
import { ThreadId } from "@t3tools/contracts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";

// Everything under the peer client, and no peer client: the composition must bring its own.
const dependencies = Layer.mergeAll(
  CoordinatorStore.layer,
  EventSink.layer,
  usageTestLayer,
  ServerSecretStore.layer,
  FetchHttpClient.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment),
).pipe(
  Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "coordinator-live-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeCrypto.layerDigest)),
);

describe("CoordinatorLive", () => {
  it.effect("installs the switch for the coordinator and its scheduler", () =>
    Effect.gen(function* () {
      const registry = yield* CoordinatorRegistry;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const control = yield* StopSwitch;
      const at = "2026-12-13T10:30:00.000Z";
      yield* registry.setCoordinatorThread(ThreadId.make("coordinator"));
      yield* store.putSetting(
        "coordinatorProfile",
        {
          name: "Work",
          scope: { patterns: [], unmatched: true },
          providerInstanceId: "work",
          model: "model-a",
          dailyBudgetUsd: 10,
          createdAt: at,
        },
        at,
      );
      yield* control.set(false);
      assert.strictEqual(yield* control.state, "off");
      yield* control.set(true);
      assert.strictEqual(yield* control.state, "on");
    }).pipe(
      Effect.provide(
        switchLive.pipe(
          Layer.provideMerge(grantLive),
          Layer.provideMerge(Layer.merge(cacheWindowLayer, deliveryLayer)),
          Layer.provideMerge(
            makeMcpTestBaseLayer({ databaseLayer: SqlitePersistence.layerMemory }),
          ),
          Layer.provideMerge(dependencies),
        ),
      ),
    ),
  );
  it.effect("builds the grant with its own client for linked environments", () =>
    Effect.gen(function* () {
      const grant = yield* CoordinatorGrant;
      const reading = yield* grant.readNamedEnvironment(
        { kind: "person" },
        { action: "restart-rucode", environmentId: EnvironmentId.make("environment-unlinked") },
      );
      assert.strictEqual(reading?.state, "not-idle");
    }).pipe(Effect.provide(grantLive.pipe(Layer.provide(dependencies)))),
  );
});
