import { assert, it } from "@effect/vitest";
import { AccountPoolError } from "@t3tools/contracts/accountPools";
import type {
  AccountSwitchRecord,
  ThreadAccountChoice,
  ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import {
  MessageId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2Command,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  AccountSwitchRefusedError,
  type AccountTurnPlanner,
  AccountTurnPlannerSlot,
  type TurnStartDecision,
} from "../accounts/switching/AccountTurnPlanner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const decodeUnknownCommand = Schema.decodeUnknownExit(OrchestrationV2Command);
const projectId = ProjectId.make("project:account-mode");
const companyProject = ProjectId.make("project:company");
const poolId = AccountPoolKey.make("pool:work");
const instanceId = ProviderInstanceId.make("codex");
const spareInstanceId = ProviderInstanceId.make("codex-spare");
const otherInstanceId = ProviderInstanceId.make("claudeAgent");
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
    ProviderAdapterRegistry.layerFromAdapters([
      adapter,
      { ...adapter, instanceId: spareInstanceId },
      { ...adapter, instanceId: otherInstanceId, driver: ProviderDriverKind.make("claudeAgent") },
    ]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        projectSettingsOverrides: { [companyProject]: { accountPools: { codex: poolId } } },
      },
    },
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
      assert.deepEqual(event.payload.accountChoice, pinnedToSpare);
    }
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, pinnedToSpare);

    yield* orchestrator.dispatch(setMode("clear", { _tag: "automatic" }));
    const cleared = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(cleared?.accountMode, { _tag: "automatic" });
    assert.deepEqual(cleared?.accountChoice, { _tag: "automatic" });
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
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.accountMode, mode);
    assert.deepEqual(shell?.accountChoice, mode);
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
      assert.deepEqual(event.payload.accountChoice, pinnedToSpare);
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

const picked = { _tag: "picked", accountKey: spareKey } as const;
const automatic = { _tag: "automatic" } as const;
const crossing = {
  target: { _tag: "account", accountKey: spareKey },
  fromOwner: "personal",
  toOwner: "org:work",
} as const;
const setChoice = {
  type: "thread.account-choice.set",
  threadId,
  commandId: CommandId.make("set:choice"),
} as const;
const send = {
  type: "message.dispatch",
  threadId,
  commandId: CommandId.make("send:parent"),
  messageId: MessageId.make("message:parent"),
  text: "Start",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
} as const;

const unexpectedPlannerCall = () => Effect.die("Unexpected account planning operation");
const unusedPlanner = {
  planThreadCreate: unexpectedPlannerCall,
  planTurnStart: unexpectedPlannerCall,
  validateAccountMode: unexpectedPlannerCall,
} satisfies AccountTurnPlanner["Service"];

it.effect.each([
  { name: "pick", choice: picked, mode: automatic },
  { name: "pin", choice: pinnedToSpare, mode: pinnedToSpare },
])(
  "stores a $name and crossing together, then only a pin refuses a pool change",
  ({ choice, mode }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const oldPoolId = AccountPoolKey.make("pool:old");
      yield* orchestrator.dispatch({ ...create(), poolId: oldPoolId });
      yield* TestClock.setTime(1000);
      const result = yield* orchestrator.dispatch({ ...setChoice, choice, crossings: [crossing] });
      const accepted = [{ ...crossing, at: DateTime.makeUnsafe(1000) }];
      assert.deepEqual(
        result.storedEvents.map(({ event }) => event.type),
        ["thread.account-mode-updated"],
      );
      const event = result.storedEvents[0]!.event;
      assert.strictEqual(event.type, "thread.account-mode-updated");
      if (event.type !== "thread.account-mode-updated") return;
      for (const thread of [event.payload, yield* orchestrator.getThreadShell(threadId)]) {
        assert.deepEqual(thread?.accountMode, mode);
        assert.deepEqual(thread?.accountChoice, choice);
        assert.deepEqual(thread?.accountPool, { poolId: "pool:old", from: "thread" });
        assert.deepEqual(thread?.acceptedCrossings, accepted);
      }
      const slot = yield* AccountTurnPlannerSlot;
      const pinned = "Spare is pinned to this thread. Unpin it first.";
      slot.current = {
        ...unusedPlanner,
        validateAccountMode: () => Effect.void,
        checkCrossing: ({ keepsPin, choice: kept }) =>
          keepsPin && kept?._tag === "pinned"
            ? Effect.fail(new AccountPoolError({ reason: "accountNotFound", message: pinned }))
            : Effect.void,
      };
      const isPin = choice._tag === "pinned";
      const move = { ...setChoice, commandId: CommandId.make("set:pool"), poolId };
      const moved = yield* Effect.result(orchestrator.dispatch(move));
      if (isPin) {
        if (moved._tag !== "Failure") return assert.fail("the pool change went through");
        assert.include(moved.failure, { _tag: "OrchestratorDispatchError", cause: pinned });
      } else assert.equal(moved._tag, "Success");
      const accountPool = { poolId: isPin ? oldPoolId : poolId, from: "thread" };
      const shell = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(shell?.accountMode, mode);
      assert.deepEqual(shell?.accountChoice, mode);
      assert.deepEqual(shell?.accountPool, accountPool);
      assert.deepEqual(shell?.acceptedCrossings, accepted);

      yield* orchestrator.dispatch(setMode("pin", pinnedToSpare));
      yield* orchestrator.dispatch({
        ...setChoice,
        commandId: CommandId.make("set:auto"),
        choice: automatic,
      });
      const cleared = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(cleared?.accountMode, automatic);
      assert.deepEqual(cleared?.accountChoice, automatic);
      assert.deepEqual(cleared?.accountPool, accountPool);
    }).pipe(
      Effect.provide(layerTest),
      Effect.provideService(AccountTurnPlannerSlot, { current: null }),
    ),
);

it.effect.each([
  { name: "replacing a pick", before: picked, command: { ...setChoice, choice: automatic } },
  {
    name: "replacing a pin through the pool",
    before: pinnedToSpare,
    command: { ...setChoice, poolId },
  },
  {
    name: "clearing a pin through the old command",
    before: pinnedToSpare,
    command: setMode("clear", automatic),
  },
  {
    name: "accepting a crossing",
    before: automatic,
    command: { ...setChoice, choice: picked, crossings: [crossing] },
  },
  {
    name: "spending kept usage",
    before: automatic,
    command: { ...setChoice, choice: { ...picked, spendKept: true } },
  },
] as const)("requires a person when an agent tries $name", ({ before, command }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ ...create(), choice: before });
    const previous = yield* orchestrator.getThreadShell(threadId);
    const error = yield* Effect.flip(orchestrator.dispatch({ ...command, createdBy: "agent" }));
    assert.include(error, { _tag: "OrchestratorDispatchError", cause: "personRequired" });
    assert.deepEqual(yield* orchestrator.getThreadShell(threadId), previous);
  }).pipe(Effect.provide(layerTest)),
);

const spareModel = { instanceId: spareInstanceId, model: "gpt-5.4" };

it.effect("stores an account and the model named with it in one command", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    const { storedEvents } = yield* orchestrator.dispatch({
      ...setChoice,
      choice: picked,
      modelSelection: spareModel,
      createdBy: "agent",
    });
    assert.deepEqual(
      storedEvents.map(({ event }) => event.type),
      ["thread.account-mode-updated", "thread.provider-switched"],
    );
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.accountChoice, picked);
    assert.deepEqual(shell?.modelSelection, spareModel);
    assert.strictEqual(shell?.providerInstanceId, spareInstanceId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "the account when the model switch fails",
    before: automatic,
    modelSelection: { ...spareModel, instanceId: ProviderInstanceId.make("not-installed") },
    error: "OrchestratorProviderAdapterError",
  },
  {
    name: "the model when the account is refused",
    before: pinnedToSpare,
    modelSelection: spareModel,
    error: "OrchestratorDispatchError",
  },
] as const)("does not store $name", ({ before, modelSelection, error: expected }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ ...create(), choice: before });
    const previous = yield* orchestrator.getThreadShell(threadId);
    const error = yield* Effect.flip(
      orchestrator.dispatch({
        ...setChoice,
        choice: picked,
        modelSelection,
        createdBy: "agent",
      }),
    );
    assert.strictEqual(error._tag, expected);
    assert.deepEqual(yield* orchestrator.getThreadShell(threadId), previous);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lets an agent choose a pool only where no person chose one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chosen = AccountPoolKey.make("pool:chosen");
    yield* orchestrator.dispatch({ ...create(), poolId: chosen });
    const openId = ThreadId.make("thread:no-pool");
    yield* orchestrator.dispatch({
      ...create(),
      commandId: CommandId.make("create:no-pool"),
      threadId: openId,
    });

    const error = yield* Effect.flip(
      orchestrator.dispatch({ ...setChoice, poolId, createdBy: "agent" }),
    );
    yield* orchestrator.dispatch({
      ...setChoice,
      commandId: CommandId.make("set:no-pool"),
      threadId: openId,
      poolId,
      createdBy: "agent",
    });

    assert.include(error, { _tag: "OrchestratorDispatchError", cause: "personRequired" });
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountPool, {
      poolId: chosen,
      from: "thread",
    });
    assert.strictEqual((yield* orchestrator.getThreadShell(openId))?.accountPool?.poolId, poolId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a crossing on an agent launch before creating a thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const error = yield* Effect.flip(
      orchestrator.dispatch({
        ...create(),
        choice: picked,
        crossings: [crossing],
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    assert.include(error, { _tag: "OrchestratorDispatchError", cause: "personRequired" });
    assert.isNull(yield* orchestrator.getThreadShell(threadId));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an answer alone keeps the pin and earlier acceptances on its own thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      ...create(),
      choice: pinnedToSpare,
      crossings: [crossing],
      poolId,
    });
    const parent = (yield* orchestrator.getThreadProjection(threadId)).thread;
    yield* TestClock.setTime(1000);
    const answer = { ...crossing, target: { _tag: "pool", poolId } } as const;
    yield* orchestrator.dispatch({ ...setChoice, crossings: [answer] });
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.accountChoice, pinnedToSpare);
    assert.deepEqual(shell?.acceptedCrossings, [
      { ...crossing, at: parent.createdAt },
      { ...answer, at: DateTime.makeUnsafe(1000) },
    ]);
    const childId = ThreadId.make("workflow-child");
    yield* orchestrator.dispatch({
      ...create(),
      commandId: CommandId.make("create:workflow"),
      threadId: childId,
      parentThreadId: threadId,
      createdBy: "system",
      creationSource: "server",
    });
    const child = yield* orchestrator.getThreadShell(childId);
    assert.deepEqual(child?.accountPool, { from: "parent", poolId });
    assert.deepEqual(child?.accountChoice, { ...pinnedToSpare, inheritedFrom: threadId });
    assert.deepEqual(child?.accountMode, pinnedToSpare);
    assert.isUndefined(child?.acceptedCrossings);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new thread accepts a personal account from the project's company pool", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const slot = yield* AccountTurnPlannerSlot;
    const answer = { ...crossing, fromOwner: "org:work", toOwner: "personal" };
    slot.current = {
      ...unusedPlanner,
      checkCrossing: () =>
        Effect.fail(
          new AccountPoolError({ reason: "crossingNotAccepted", message: "Copy is personal" }),
        ),
      planThreadCreate: (input) => {
        assert.equal(input.projectPoolId, poolId);
        assert.deepEqual(input.accountChoice, picked);
        assert.deepEqual(input.crossings, [answer]);
        return Effect.succeed({
          modelSelection: { ...input.modelSelection, instanceId: spareInstanceId },
          accountMode: automatic,
          accountPool: { poolId, from: "project" },
        });
      },
    };
    yield* orchestrator.dispatch({
      ...create(),
      projectId: companyProject,
      choice: picked,
      crossings: [answer],
    });
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(thread.providerInstanceId, spareInstanceId);
    assert.deepEqual(thread.accountPool, { poolId, from: "project" });
    assert.deepEqual(thread.acceptedCrossings, [{ ...answer, at: thread.createdAt }]);
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AccountTurnPlannerSlot, { current: null }),
  ),
);

it.effect.each(["native import", "update"] as const)(
  "checks owners before a crossing on %s",
  (operation) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const slot = yield* AccountTurnPlannerSlot;
      if (operation === "update") yield* orchestrator.dispatch(create());
      const previous = yield* orchestrator.getThreadShell(threadId);
      slot.current = {
        ...unusedPlanner,
        checkCrossing: (input) => {
          assert.deepEqual(input, {
            modelSelection: create().modelSelection,
            choice: picked,
            poolId,
            crossings: [crossing],
          });
          return Effect.fail(
            new AccountPoolError({
              reason: "crossingNotAccepted",
              message: "crossingNotAccepted",
            }),
          );
        },
      };
      const error = yield* Effect.flip(
        orchestrator.dispatch({
          ...(operation === "native import"
            ? {
                ...create(),
                importedNativeThread: {
                  ref: { driver: adapter.driver, nativeId: "native", strength: "strong" as const },
                },
              }
            : setChoice),
          choice: picked,
          poolId,
          crossings: [crossing],
        }),
      );
      assert.include(error, { _tag: "OrchestratorDispatchError", cause: "crossingNotAccepted" });
      assert.deepEqual(yield* orchestrator.getThreadShell(threadId), previous);
    }).pipe(
      Effect.provide(layerTest),
      Effect.provideService(AccountTurnPlannerSlot, { current: null }),
    ),
);

const delegation = (
  run: OrchestrationV2Run,
  modelSelection: ModelSelection,
  accountChoice?: Extract<ThreadAccountChoice, { _tag: "picked" }>,
) =>
  ({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId: threadId,
    parentRunId: run.id,
    parentNodeId: run.rootNodeId!,
    task: "Research",
    modelSelection,
    accountChoice,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  }) as const;

it.effect.each([
  { name: "spend kept usage", parent: automatic, named: { ...picked, spendKept: true } },
  {
    name: "override an inherited pin",
    parent: pinnedToSpare,
    named: { _tag: "picked", accountKey: mainKey },
  },
] as const)("refuses to let a delegated agent $name", ({ parent, named }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ ...create(), choice: parent });
    yield* orchestrator.dispatch(send);
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const error = yield* Effect.flip(
      orchestrator.dispatch(delegation(run!, create().modelSelection, named)),
    );
    assert.include(error, { _tag: "OrchestratorDispatchError", cause: "personRequired" });
    assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).subagents, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "follows the pool it was given", parent: automatic, refused: false },
  { name: "cannot leave a pinned parent through a pool", parent: pinnedToSpare, refused: true },
] as const)("a delegated child $name", ({ parent, refused }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const named = AccountPoolKey.make("pool:named");
    yield* orchestrator.dispatch({ ...create(), choice: parent, poolId });
    yield* orchestrator.dispatch(send);
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const result = yield* Effect.result(
      orchestrator.dispatch({
        ...delegation(run!, create().modelSelection),
        poolId: named,
      }),
    );
    const { subagents } = yield* orchestrator.getThreadProjection(threadId);
    if (refused) {
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.include(result.failure, { cause: "personRequired" });
      assert.deepEqual(subagents, []);
      return;
    }
    const { thread } = yield* orchestrator.getThreadProjection(subagents[0]!.childThreadId!);
    assert.deepEqual(thread.accountPool, { poolId: named, from: "thread" });
    assert.deepEqual(thread.accountChoice, automatic);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "inherits a pin across instances",
    parent: pinnedToSpare,
    target: spareInstanceId,
    named: undefined,
    expected: { ...pinnedToSpare, inheritedFrom: threadId },
    mode: pinnedToSpare,
    inheritsPool: true,
  },
  {
    name: "does not inherit a pick or spending permission",
    parent: { ...picked, spendKept: true },
    target: instanceId,
    named: undefined,
    expected: undefined,
    mode: undefined,
    inheritsPool: true,
  },
  {
    name: "stores only the named pick",
    parent: automatic,
    target: spareInstanceId,
    named: picked,
    expected: picked,
    mode: automatic,
    inheritsPool: true,
  },
  {
    name: "leaves a different provider to its defaults",
    parent: pinnedToSpare,
    target: otherInstanceId,
    named: undefined,
    expected: undefined,
    mode: undefined,
    inheritsPool: false,
  },
] as const)("a delegated child $name", ({ parent, target, named, expected, mode, inheritsPool }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ ...create(), choice: parent, poolId, crossings: [crossing] });
    yield* orchestrator.dispatch(send);
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const modelSelection = { instanceId: target, model: "child" };
    const slot = yield* AccountTurnPlannerSlot;
    let planned = 0;
    slot.current = {
      ...unusedPlanner,
      planTurnStart: ({ thread, run }) => {
        assert.strictEqual(run.message.text, "Research");
        assert.deepEqual(run.modelSelection, modelSelection);
        assert.deepEqual(thread.thread.accountChoice, expected);
        return Effect.succeed({ _tag: "stay" });
      },
      planThreadCreate: (input) => {
        assert.deepEqual(input.modelSelection, modelSelection);
        assert.deepEqual(input.accountChoice, named);
        assert.isUndefined(input.accountMode);
        assert.isUndefined(input.launchInstanceId);
        assert.isFalse(input.isInstanceDisabled(target));
        planned++;
        return Effect.succeed({ modelSelection, accountMode: undefined });
      },
    };
    const request = delegation(run!, modelSelection, named);
    yield* orchestrator.dispatch(request);
    assert.strictEqual(planned, 1);
    const { subagents } = yield* orchestrator.getThreadProjection(threadId);
    const { thread } = yield* orchestrator.getThreadProjection(subagents[0]!.childThreadId!);
    assert.deepEqual(thread.accountPool, inheritsPool ? { poolId, from: "parent" } : undefined);
    assert.deepEqual(thread.accountChoice, expected);
    assert.deepEqual(thread.accountMode, mode);
    assert.deepEqual(thread.modelSelection, modelSelection);
    assert.isUndefined(thread.acceptedCrossings);
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AccountTurnPlannerSlot, { current: null }),
  ),
);

const assignPool = { poolId, from: "account" } as const;
const refusal = {
  _tag: "refuse",
  error: new AccountSwitchRefusedError({
    reason: "signInMismatch",
    provider: "codex",
    accountLabel: "Main",
  }),
  assignPool,
} as const;
const waiting = {
  _tag: "wait",
  wait: { reason: "emptyPool", accountKey: null, until: null, canSpendKept: false },
  assignPool,
} as const;
const move = {
  _tag: "move",
  modelSelection: { ...create().modelSelection, instanceId: spareInstanceId },
  record: switchRecord,
  clearsMode: true,
  canStay: true,
  assignPool,
} as const;

it.effect.each([
  { name: "refusal", queued: false, decision: refusal, expected: instanceId, choice: picked },
  { name: "queued refusal", queued: true, decision: refusal, expected: instanceId, choice: picked },
  {
    name: "stay",
    queued: false,
    decision: { _tag: "stay", assignPool },
    expected: instanceId,
    choice: picked,
  },
  { name: "wait", queued: false, decision: waiting, expected: instanceId, choice: picked },
  { name: "move", queued: false, decision: move, expected: spareInstanceId, choice: automatic },
  { name: "queued wait", queued: true, decision: waiting, expected: instanceId, choice: picked },
  {
    name: "queued move",
    queued: true,
    decision: move,
    expected: spareInstanceId,
    choice: automatic,
  },
] as const)("saves the planner's pool once on $name", ({ queued, decision, expected, choice }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const slot = yield* AccountTurnPlannerSlot;
    yield* orchestrator.dispatch({ ...create(), choice: picked });
    if (queued) {
      yield* orchestrator.dispatch(send);
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make("queued"),
        messageId: MessageId.make("queued"),
        dispatchMode: { type: "queue_after_active" },
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt"),
        threadId,
        runId: runs[0]!.id,
      });
    }
    const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
    slot.current = {
      ...unusedPlanner,
      planTurnStart: ({ thread, run }) => {
        assert.strictEqual(thread.thread.id, threadId);
        assert.isUndefined(thread.thread.accountPool);
        assert.deepEqual(run.modelSelection, create().modelSelection);
        assert.strictEqual(run.message.text, send.text);
        return Effect.succeed(decision satisfies TurnStartDecision);
      },
    };
    yield* orchestrator.dispatch(
      queued ? { type: "queue.resume", commandId: CommandId.make("resume"), threadId } : send,
    );
    const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
    const status = {
      refuse: "failed",
      wait: "queued",
      stay: "starting",
      move: "starting",
    } as const;
    assert.strictEqual(runs.at(-1)?.status, status[decision._tag]);
    assert.deepEqual(
      runs.at(-1)?.accountWait,
      decision._tag === "wait" ? decision.wait : undefined,
    );
    assert.strictEqual(runs.at(-1)?.providerInstanceId, expected);
    assert.deepEqual(thread.accountPool, assignPool);
    assert.deepEqual(thread.accountChoice, choice);
    assert.deepEqual(thread.accountMode, automatic);
    const events = yield* orchestrator
      .streamStoredEventsFrom({
        threadId,
        afterSequence,
        throughSequence: yield* orchestrator.getThreadEventSequence(threadId),
      })
      .pipe(Stream.runCollect);
    assert.deepEqual(
      events.flatMap(({ event, commandId }) =>
        event.type === "thread.account-mode-updated"
          ? [{ pool: event.payload.accountPool, commandId }]
          : [],
      ),
      [{ pool: assignPool, commandId: queued ? null : send.commandId }],
    );
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AccountTurnPlannerSlot, { current: null }),
  ),
);
