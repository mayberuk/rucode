import { assert, it } from "@effect/vitest";
import {
  AccountKey,
  AccountPoolKey,
  type AccountSwitchRecord,
  CommandId,
  EnvironmentId,
  EventId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadAccountMode,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const decodeUnknownCommand = Schema.decodeUnknownExit(OrchestrationV2Command);
const projectId = ProjectId.make("project:account-mode");
const instanceId = ProviderInstanceId.make("codex");
const spareInstanceId = ProviderInstanceId.make("codex-spare");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed to change a thread's account mode"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "account-mode" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:account-mode");
const mainKey = AccountKey.make("account:main");
const spareKey = AccountKey.make("account:spare");

const create = (accountMode?: ThreadAccountMode) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: "New thread",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(accountMode === undefined ? {} : { accountMode }),
    createdBy: "user",
    creationSource: "web",
  }) as const;

const setMode = (label: string, accountMode: ThreadAccountMode, target = threadId) =>
  ({
    type: "thread.account-mode.set",
    commandId: CommandId.make(`account-mode:${label}`),
    threadId: target,
    accountMode,
  }) as const;

const pinnedToSpare: ThreadAccountMode = { _tag: "pinned", accountKey: spareKey };

it.effect("records a pin on the thread and its update event, then clears it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.accountMode);

    const pinned = yield* orchestrator.dispatch(setMode("pin", pinnedToSpare));
    assert.deepEqual(
      pinned.storedEvents.map(({ event }) => event.type),
      ["thread.account-mode-updated"],
    );
    const event = pinned.storedEvents[0]!.event;
    assert.strictEqual(event.type, "thread.account-mode-updated");
    if (event.type === "thread.account-mode-updated") {
      assert.deepEqual(event.payload.accountMode, pinnedToSpare);
    }
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, pinnedToSpare);

    yield* orchestrator.dispatch(setMode("clear", { _tag: "automatic" }));
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, {
      _tag: "automatic",
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a return-at-reset mode with its time", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    const mode: ThreadAccountMode = {
      _tag: "returnAtReset",
      accountKey: mainKey,
      at: DateTime.makeUnsafe("2026-12-22T18:00:00.000Z"),
    };
    yield* orchestrator.dispatch(setMode("return", mode));
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, mode);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("creates a thread with its initial pinned mode", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const created = yield* orchestrator.dispatch(create(pinnedToSpare));
    const event = created.storedEvents.find(({ event }) => event.type === "thread.created")?.event;
    assert.strictEqual(event?.type, "thread.created");
    if (event?.type === "thread.created") {
      assert.deepEqual(event.payload.accountMode, pinnedToSpare);
    }
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, pinnedToSpare);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a mode for a thread that does not exist", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const error = yield* Effect.flip(
      orchestrator.dispatch(setMode("missing", pinnedToSpare, ThreadId.make("thread:missing"))),
    );
    assert.strictEqual(error._tag, "OrchestratorProjectionError");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a mode for a deleted thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:account-mode"),
      threadId,
    });
    const error = yield* Effect.flip(orchestrator.dispatch(setMode("deleted", pinnedToSpare)));
    assert.strictEqual(error._tag, "OrchestratorDispatchError");
  }).pipe(Effect.provide(layerTest)),
);

it.each([
  { name: "a pin without an account", accountMode: { _tag: "pinned" } },
  { name: "a return without a time", accountMode: { _tag: "returnAtReset", accountKey: "a" } },
  { name: "an unknown mode", accountMode: { _tag: "roundRobin" } },
])("rejects $name when decoding the command", ({ accountMode }) => {
  const decoded = decodeUnknownCommand({
    type: "thread.account-mode.set",
    commandId: "account-mode:invalid",
    threadId,
    accountMode,
  });
  assert.isTrue(Exit.isFailure(decoded));
});

const switchAt = DateTime.makeUnsafe("2026-12-22T10:00:00.000Z");
const switchRecord: AccountSwitchRecord = {
  switchId: "switch:1",
  threadId,
  environmentId: EnvironmentId.make("environment:devbox"),
  runId: null,
  threadTitle: "New thread",
  provider: "codex",
  poolKey: AccountPoolKey.make("pool:codex"),
  fromAccountKey: mainKey,
  toAccountKey: spareKey,
  fromInstanceId: instanceId,
  toInstanceId: spareInstanceId,
  at: switchAt,
  reason: "fiveHourLow",
  trigger: {
    windowKind: "session",
    leftPercent: 4,
    resetsAt: DateTime.makeUnsafe("2026-12-22T11:30:00.000Z"),
  },
  method: "nativeResume",
  contextTokens: 120_000,
  compactedFromTokens: null,
  savedMinutes: 90,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};

const seedSwitchItem = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply({
    id: EventId.make("account-switch:item"),
    type: "turn-item.updated",
    threadId,
    occurredAt: switchAt,
    payload: {
      id: TurnItemId.make("item:account-switch"),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: switchAt,
      completedAt: switchAt,
      updatedAt: switchAt,
      type: "account_switch",
      switch: switchRecord,
    },
  });
});

const switchItems = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projection = yield* projections.getThreadProjection(threadId);
  return projection.turnItems.flatMap((item) =>
    item.type === "account_switch" ? [item.switch] : [],
  );
});

const settle = (switchId: string) =>
  ({
    type: "thread.account-switch.settle",
    commandId: CommandId.make(`account-switch:settle:${switchId}`),
    threadId,
    switchId,
    firstTurnCacheWriteTokens: 48_000,
    settledAt: DateTime.makeUnsafe("2026-12-22T10:05:00.000Z"),
  }) as const;

it.effect("settles the matching switch with its first-turn cache cost and time", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* seedSwitchItem;

    const result = yield* orchestrator.dispatch(settle("switch:1"));
    assert.deepEqual(
      result.storedEvents.map(({ event }) => event.type),
      ["turn-item.updated"],
    );
    assert.deepEqual(yield* switchItems, [
      {
        ...switchRecord,
        firstTurnCacheWriteTokens: 48_000,
        settledAt: DateTime.makeUnsafe("2026-12-22T10:05:00.000Z"),
      },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores a settle for an unknown switch", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* seedSwitchItem;

    const result = yield* orchestrator.dispatch(settle("switch:unknown"));
    assert.lengthOf(result.storedEvents, 0);
    assert.deepEqual(yield* switchItems, [switchRecord]);
  }).pipe(Effect.provide(layerTest)),
);
