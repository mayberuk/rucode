import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Mcp from "../../testkit/McpToolkitSupport.ts";
import * as Calls from "../coordinator/CoordinatorCalls.ts";
import * as Grant from "../coordinator/CoordinatorGrant.ts";
import * as Registry from "../coordinator/CoordinatorRegistry.ts";
import { usageTestLayer } from "../coordinator/CoordinatorUsage.testkit.ts";
import * as Wake from "../coordinator/WakeScheduler.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as Worker from "../orchestration-v2/EffectWorker.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Adapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

export const coordinator = ThreadId.make("coordinator");
export const chief = ThreadId.make("chief");
export const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "model-a" };

export const until = Effect.fn("test.until")(function* (
  matches: (event: OrchestrationV2DomainEvent) => boolean,
) {
  const sink = yield* EventSinkV2;
  yield* sink.stream({ afterSequence: 0 }).pipe(
    Stream.filter(({ event }) => matches(event)),
    Stream.take(1),
    Stream.runDrain,
  );
});

export function server(cwd: string, name: string, chiefDatabase?: string) {
  const turns: Mcp.ScriptedStartedTurn[] = [];
  const adapter = Mcp.makeScriptedProviderAdapter({
    ...modelSelection,
    driver,
    cwd,
    capabilities: ClaudeProviderCapabilities,
    turns,
  });
  const layer = Calls.layer.pipe(
    Layer.provideMerge(Grant.layer),
    Layer.provideMerge(Registry.layer),
    Layer.provideMerge(Layer.mergeAll(Store.layer, Wake.deliveryLayer, usageTestLayer)),
    Layer.provideMerge(
      Mcp.makeMcpTestBaseLayer({
        name,
        environmentDescriptor: descriptorOf(name, name),
        settings: {
          chiefThreadId: chiefDatabase ? chief : null,
          textGenerationModelSelection: modelSelection,
        },
        databaseLayer: chiefDatabase
          ? Sqlite.layerFromPath(chiefDatabase).pipe(Layer.provide(NodeServices.layer))
          : Sqlite.layerMemory,
        adapterRegistry: Adapters.layerSingle(adapter),
      }),
    ),
    Layer.fresh,
  );
  const create = Effect.fn("test.createThread")(function* (threadId: ThreadId) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-" + threadId),
      threadId,
      projectId: ProjectId.make("project"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    if (threadId === coordinator)
      yield* (yield* Registry.CoordinatorRegistry).setCoordinatorThread(threadId);
  });
  const turn = Effect.fn("test.turn")(function* (threadId: ThreadId, count = 1) {
    yield* (yield* Worker.OrchestrationEffectWorkerV2).drain();
    const started = turns.filter(({ turn }) => turn.threadId === threadId);
    expect(started).toHaveLength(count);
    const current = started[count - 1]!;
    yield* until(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.payload.runAttemptId === current.turn.attemptId &&
        event.payload.status === "running",
    );
    return current;
  });
  return { layer, create, turn };
}
