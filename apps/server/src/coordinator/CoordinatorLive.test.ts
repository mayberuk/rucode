import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { layerCoordinatorInputs } from "../chief/ChiefLive.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitManager from "../git/GitManager.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorGrant } from "./CoordinatorGrant.ts";
import { stubEnvironment } from "./CoordinatorGrant.testkit.ts";
import { CoordinatorLive, grantLive, switchLive } from "./CoordinatorLive.ts";
import { WorkReading } from "../promises/WorkReading.ts";
import { checkHardRules, HardRulesSlot } from "./HardRules.ts";
import { StopSwitch } from "../chief/services.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { cacheWindowLayer, deliveryLayer } from "./WakeScheduler.ts";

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

const live = CoordinatorLive.pipe(
  Layer.provide(layerCoordinatorInputs),
  Layer.provide(
    Layer.mergeAll(
      OrchestrationEventStore.layer,
      HostResources.layer.pipe(Layer.provide(NativeTelemetryClient.layerTest())),
      GitManager.layer.pipe(
        Layer.provide(PullRequestService.layer),
        Layer.provide(PullRequestProviderRegistry.layer),
        Layer.provide(PullRequestFilesViewed.layer),
        Layer.provide(PullRequestReadCache.layer),
        Layer.provide(SourceControlRateLimit.layer),
      ),
      Layer.succeed(ServerActivation, Effect.never),
    ),
  ),
  Layer.provideMerge(Layer.succeed(HardRulesSlot, { current: null })),
  Layer.provideMerge(makeMcpTestBaseLayer({ databaseLayer: SqlitePersistence.layerMemory })),
  Layer.provideMerge(dependencies),
);

describe("CoordinatorLive", () => {
  it.effect("installs the hard rules for the registered coordinator", () =>
    Effect.gen(function* () {
      const coordinator = ThreadId.make("coordinator");
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const registry = yield* CoordinatorRegistry;
      const now = DateTime.makeUnsafe("2026-12-29T12:00:00Z");
      yield* projection.apply(
        threadCreatedEvent("created:coordinator", makeThread(coordinator, now)),
      );
      yield* registry.setCoordinatorThread(coordinator);
      const slot = yield* HardRulesSlot;
      const refusal = yield* checkHardRules(slot, {
        threadId: coordinator,
        runId: null,
        toolName: "Bash",
        toolInput: { command: "git worktree remove x" },
        fromHelper: false,
      });
      assert.include(refusal ?? "", "agents do not delete worktrees");
    }).pipe(Effect.provide(live)),
  );
  it.effect("offers the reading of this login's work, ready to try included", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-live-reading-" });
      const reading = yield* WorkReading.pipe(
        Effect.flatMap(({ read }) => read),
        Effect.provide(
          live.pipe(
            Layer.provide(
              ReadyToTry.layer.pipe(
                Layer.provide(ProcessRunner.layer),
                Layer.provide(dependencies),
              ),
            ),
            Layer.provide(
              Layer.succeed(HostProcess.Environment, {
                DISPATCH_INITIATIVES_ROOT: `${root}/initiatives`,
                DP_RUN_FEED: `${root}/runs.jsonl`,
              }),
            ),
          ),
        ),
      );
      assert.deepStrictEqual(reading.failed, []);
      assert.deepStrictEqual(reading.initiatives, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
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
