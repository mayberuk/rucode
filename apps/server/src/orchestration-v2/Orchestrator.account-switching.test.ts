import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  AccountSwitchRefusedError,
  type AccountTurnPlanner,
  AccountTurnPlannerSlot,
  type TurnStartDecision,
  type TurnStartInput,
} from "../accounts/switching/AccountTurnPlanner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { lastQueuePosition } from "./QueuedRunOrder.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const nativeSwitch = vi.hoisted(() => ({ codex: false }));

vi.mock("@t3tools/shared/accountSwitching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/accountSwitching")>()),
  get CODEX_ACCOUNT_SWITCH_NATIVE() {
    return nativeSwitch.codex;
  },
}));

let backgroundRunning = true;

afterEach(() => {
  backgroundRunning = true;
  nativeSwitch.codex = false;
});

const projectId = ProjectId.make("project:account-switching");
const mainInstanceId = ProviderInstanceId.make("codex");
const spareInstanceId = ProviderInstanceId.make("codex_account_1");
const codexDriver = ProviderDriverKind.make("codex");
const makeAdapter = (instanceId: ProviderInstanceId) =>
  ({
    instanceId,
    driver: codexDriver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("The effect worker is off, so no provider session opens"),
  }) as ProviderAdapter.ProviderAdapter["Service"];
const makeBusyAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  ...makeAdapter(instanceId),
  openSession: (input) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: codexDriver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: codexDriver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/workspace",
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          hasPendingBackgroundWorkForThread: () => Effect.succeed(backgroundRunning),
        }) as Partial<ProviderAdapter.ProviderAdapterSessionRuntime> as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
});
const layerDatabase = SqlitePersistence.layerMemory;
const layerFor = (registry: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry({ name: "account-switching" }, registry, {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
    }),
  );
const layerTest = layerFor(
  ProviderAdapterRegistry.layerFromAdapters([
    makeAdapter(mainInstanceId),
    makeAdapter(spareInstanceId),
  ]),
);
// One continuation key for both logins, so a move resumes the native thread and ends its session.
const sharingHistory = (registry: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>) =>
  Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.map(ProviderAdapterRegistry.ProviderAdapterRegistryV2, (registry) => ({
      ...registry,
      getMetadata: () =>
        Effect.succeed({
          driver: codexDriver,
          continuationKey: "codex:shared-history",
          enabled: true,
          capabilities: CodexProviderCapabilities,
        }),
    })),
  ).pipe(Layer.provide(registry));
const layerSharedHistory = layerFor(
  sharingHistory(
    ProviderAdapterRegistry.layerFromAdapters([
      makeBusyAdapter(mainInstanceId),
      makeBusyAdapter(spareInstanceId),
    ]),
  ),
);

const threadId = ThreadId.make("thread:account-switching");
const mainKey = AccountKey.make("account:main");
const spareKey = AccountKey.make("account:spare");
const workKey = AccountKey.make("account:work");
const mainSelection: ModelSelection = { instanceId: mainInstanceId, model: "gpt-5.1-codex" };
const spareSelection: ModelSelection = { instanceId: spareInstanceId, model: "gpt-5.1-codex" };
const dueReturn: ThreadAccountMode = {
  _tag: "returnAtReset",
  accountKey: mainKey,
  at: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
};

const switchRecord: AccountSwitchRecord = {
  switchId: "switch:planned",
  threadId,
  environmentId: EnvironmentId.make("environment:devbox"),
  runId: null,
  threadTitle: "New thread",
  provider: "codex",
  poolKey: AccountPoolKey.make("pool:codex"),
  fromAccountKey: mainKey,
  toAccountKey: spareKey,
  fromInstanceId: mainInstanceId,
  toInstanceId: spareInstanceId,
  at: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
  reason: "returnAtReset",
  trigger: null,
  method: "nativeResume",
  contextTokens: 120_000,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};

const moveToSpare: TurnStartDecision = {
  _tag: "move",
  modelSelection: spareSelection,
  record: switchRecord,
  clearsMode: true,
  canStay: true,
};

interface StubPlanner {
  readonly service: AccountTurnPlanner["Service"];
  readonly turnStarts: Array<TurnStartInput>;
  readonly validated: Array<{ readonly modelSelection: ModelSelection; mode: ThreadAccountMode }>;
  readonly creates: Array<{
    readonly modelSelection: ModelSelection;
    readonly accountMode: ThreadAccountMode | undefined;
  }>;
}

const stubPlanner = (options: {
  readonly turnStarts?: ReadonlyArray<TurnStartDecision>;
  readonly create?: Effect.Effect<ModelSelection, AccountSwitchRefusedError>;
  readonly pick?: (
    input: Parameters<AccountTurnPlanner["Service"]["planThreadCreate"]>[0],
  ) => ModelSelection;
  readonly validate?: Effect.Effect<void, AccountSwitchRefusedError>;
}): StubPlanner => {
  const turnStarts: Array<TurnStartInput> = [];
  const validated: StubPlanner["validated"] = [];
  const creates: StubPlanner["creates"] = [];
  return {
    turnStarts,
    validated,
    creates,
    service: {
      planThreadCreate: (input) =>
        Effect.suspend(() => {
          creates.push({
            modelSelection: input.modelSelection,
            accountMode: input.accountMode,
          });
          return (
            options.create ??
            Effect.succeed(options.pick === undefined ? input.modelSelection : options.pick(input))
          );
        }).pipe(
          Effect.map((modelSelection) => ({
            modelSelection,
            accountMode: input.accountMode,
            ...(input.launchInstanceId && { launchInstanceId: input.launchInstanceId }),
          })),
        ),
      planTurnStart: (input) =>
        Effect.sync(() => {
          turnStarts.push(input);
          return options.turnStarts?.[turnStarts.length - 1] ?? { _tag: "stay" };
        }),
      validateAccountMode: (thread, mode) =>
        Effect.suspend(() => {
          validated.push({ modelSelection: thread.modelSelection, mode });
          return options.validate ?? Effect.void;
        }),
    },
  };
};

const withPlanner =
  (planner: StubPlanner, layer = layerTest) =>
  <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | Orchestrator.OrchestratorV2
      | ProjectionStore.ProjectionStoreV2
      | EffectOutbox.EffectOutboxV2
      | EventSink.EventSinkV2
      | ProviderSessionManager.ProviderSessionManagerV2
      | Scope.Scope
    >,
  ) =>
    effect.pipe(
      Effect.provide(layer),
      Effect.provideService(AccountTurnPlannerSlot, { current: planner.service }),
    );

const create = (accountMode?: ThreadAccountMode) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title: "New thread",
    modelSelection: mainSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(accountMode === undefined ? {} : { accountMode }),
    createdBy: "user",
    creationSource: "web",
  }) as const;

const sendCommandId = CommandId.make("send:account-switching");
const send = {
  type: "message.dispatch",
  commandId: sendCommandId,
  threadId,
  messageId: MessageId.make("message:account-switching"),
  text: "Keep going",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
} as const;

const readThread = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projection = yield* projections.getThreadProjection(threadId);
  const effects = yield* outbox.listByCommandId(sendCommandId);
  return {
    projection,
    turnStartRunIds: effects.flatMap((effect) =>
      effect.request.type === "provider-turn.start" ? [effect.request.runId] : [],
    ),
  };
});

it.effect(
  "a move switches the thread to the destination, starts the run there and records the switch first",
  () => {
    const planner = stubPlanner({ turnStarts: [moveToSpare] });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(create(dueReturn));
      const result = yield* orchestrator.dispatch(send);

      const switched = result.storedEvents.filter(
        ({ event }) => event.type === "thread.provider-switched",
      );
      assert.lengthOf(switched, 1);
      assert.strictEqual(switched[0]!.event.providerInstanceId, spareInstanceId);

      const { projection, turnStartRunIds } = yield* readThread;
      assert.lengthOf(projection.runs, 1);
      const run = projection.runs[0]!;
      assert.strictEqual(run.status, "starting");
      assert.strictEqual(run.providerInstanceId, spareInstanceId);
      assert.deepEqual(turnStartRunIds, [run.id]);
      assert.deepEqual(projection.thread.modelSelection, spareSelection);
      assert.deepEqual(projection.thread.accountMode, { _tag: "automatic" });

      assert.lengthOf(planner.turnStarts, 1);
      assert.strictEqual(planner.turnStarts[0]!.run.id, run.id);
      assert.deepEqual(planner.turnStarts[0]!.run.modelSelection, mainSelection);

      const runItems = projection.turnItems
        .filter((item) => item.runId === run.id)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const switchItems = runItems.filter((item) => item.type === "account_switch");
      assert.lengthOf(switchItems, 1);
      assert.strictEqual(runItems[0]!.type, "account_switch");
      assert.deepEqual(switchItems[0]!.type === "account_switch" && switchItems[0]!.switch, {
        ...switchRecord,
        runId: run.id,
      });
      assert.strictEqual(runItems[1]!.type, "user_message");
    }).pipe(withPlanner(planner));
  },
);

it.effect(
  "an immediate send that moves a live session writes the switch, the handoff, then the prompt",
  () => {
    const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, moveToSpare] });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* orchestrator.dispatch(create(dueReturn));
      yield* orchestrator.dispatch(send);
      const [first] = (yield* projections.getThreadProjection(threadId)).runs;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:first"),
        threadId,
        runId: first!.id,
      });
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make("send:second"),
        messageId: MessageId.make("message:second"),
        text: "And now this",
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const second = projection.runs.find((run) => run.id !== first!.id)!;
      assert.strictEqual(second.providerInstanceId, spareInstanceId);
      assert.lengthOf(planner.turnStarts, 2);
      const runItems = projection.turnItems
        .filter((item) => item.runId === second.id)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      assert.deepEqual(
        runItems.map((item) => item.type),
        ["account_switch", "handoff", "user_message"],
      );
      const switchItem = runItems[0]!;
      assert.deepEqual(switchItem.type === "account_switch" && switchItem.switch, {
        ...switchRecord,
        runId: second.id,
        method: "summaryHandoff",
      });
    }).pipe(withPlanner(planner));
  },
);

it.effect(
  "a moved thread and its children keep their launch settings until another instance is picked",
  () => {
    const planner = stubPlanner({
      turnStarts: [{ ...moveToSpare, launchInstanceId: mainInstanceId }],
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const readParent = projections.getThreadProjection(threadId);
      const pick = (modelSelection: ModelSelection) =>
        orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`pick:${modelSelection.instanceId}:${modelSelection.model}`),
          threadId,
          modelSelection,
        });
      yield* orchestrator.dispatch(create(dueReturn));
      yield* orchestrator.dispatch(send);
      const moved = yield* readParent;
      assert.strictEqual(moved.thread.providerInstanceId, spareInstanceId);
      assert.strictEqual(moved.thread.launchInstanceId, mainInstanceId);

      const run = moved.runs[0]!;
      const childOn = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate:${modelSelection.instanceId}`),
          parentThreadId: threadId,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Research the sources",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const task = (yield* readParent).subagents.find(
          ({ providerInstanceId }) => providerInstanceId === modelSelection.instanceId,
        );
        return (yield* projections.getThreadProjection(task!.childThreadId!)).thread;
      });
      assert.strictEqual((yield* childOn(spareSelection)).launchInstanceId, mainInstanceId);
      assert.isUndefined((yield* childOn(mainSelection)).launchInstanceId);

      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:moved"),
        threadId,
        runId: run.id,
      });
      yield* pick({ ...spareSelection, model: "gpt-5.4" });
      assert.strictEqual((yield* readParent).thread.launchInstanceId, mainInstanceId);

      yield* pick(mainSelection);
      const picked = (yield* readParent).thread;
      assert.deepEqual(picked.modelSelection, mainSelection);
      assert.isUndefined(picked.launchInstanceId);
      yield* pick(spareSelection);
      assert.isUndefined((yield* readParent).thread.launchInstanceId);
    }).pipe(withPlanner(planner));
  },
);

it.effect("a stay starts the run on the thread's own instance without a switch item", () => {
  const planner = stubPlanner({});
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    const result = yield* orchestrator.dispatch(send);

    assert.isFalse(
      result.storedEvents.some(({ event }) => event.type === "thread.provider-switched"),
    );
    const { projection, turnStartRunIds } = yield* readThread;
    const run = projection.runs[0]!;
    assert.strictEqual(run.providerInstanceId, mainInstanceId);
    assert.deepEqual(turnStartRunIds, [run.id]);
    assert.isFalse(projection.turnItems.some((item) => item.type === "account_switch"));
    assert.strictEqual(planner.turnStarts[0]!.run.id, run.id);
  }).pipe(withPlanner(planner));
});

it.effect("a refusal fails the run with the planner's message and starts no provider turn", () => {
  const planner = stubPlanner({
    turnStarts: [
      {
        _tag: "refuse",
        error: new AccountSwitchRefusedError({
          reason: "signInMismatch",
          accountLabel: "Spare",
          provider: "codex",
        }),
      },
    ],
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    const result = yield* orchestrator.dispatch(send);

    assert.isFalse(
      result.storedEvents.some(({ event }) => event.type === "thread.provider-switched"),
    );
    const { projection, turnStartRunIds } = yield* readThread;
    assert.lengthOf(projection.runs, 1);
    const run = projection.runs[0]!;
    assert.strictEqual(run.status, "failed");
    assert.isNotNull(run.completedAt);
    assert.deepEqual(turnStartRunIds, []);
    const errors = projection.turnItems.filter(
      (item) => item.runId === run.id && item.type === "error",
    );
    assert.lengthOf(errors, 1);
    const error = errors[0]!;
    assert.strictEqual(error.title, "Turn failed to start");
    assert.strictEqual(
      error.type === "error" ? error.failure.message : null,
      "Spare is signed in as a different account on this machine. Sign in to Spare again in Settings → Accounts.",
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.runId === run.id && (item.status === "running" || item.status === "pending"),
      ),
    );
  }).pipe(withPlanner(planner));
});

it.effect(
  "a refused deferred start is rejected with the message and leaves no run to release",
  () => {
    const planner = stubPlanner({
      turnStarts: [
        {
          _tag: "refuse",
          error: new AccountSwitchRefusedError({
            reason: "signInMismatch",
            accountLabel: "Spare",
            provider: "codex",
          }),
        },
      ],
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(create());
      const error = yield* Effect.flip(
        orchestrator.dispatch({ ...send, dispatchMode: { type: "defer_start" } }),
      );
      assert.strictEqual(error._tag, "OrchestratorDispatchError");
      assert.strictEqual(
        error._tag === "OrchestratorDispatchError" ? error.cause : null,
        "Spare is signed in as a different account on this machine. Sign in to Spare again in Settings → Accounts.",
      );
      const { projection, turnStartRunIds } = yield* readThread;
      assert.lengthOf(projection.runs, 0);
      assert.deepEqual(turnStartRunIds, []);
    }).pipe(withPlanner(planner));
  },
);

it.effect("a new thread starts on the instance picked from its selected pool", () => {
  const poolId = AccountPoolKey.make("pool:work");
  const planner = stubPlanner({
    pick: (input) => (input.poolId === poolId ? spareSelection : mainSelection),
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({ ...create({ _tag: "automatic" }), poolId });
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.accountPool, { poolId, from: "thread" });
    assert.deepEqual(shell?.modelSelection, spareSelection);
    assert.deepEqual(shell?.accountMode, { _tag: "automatic" });
  }).pipe(withPlanner(planner));
});

it.effect("a delegated child starts on the instance picked from its parent's pool", () => {
  const poolId = AccountPoolKey.make("pool:work");
  const planner = stubPlanner({
    pick: (input) =>
      input.parentPoolId === poolId &&
      input.accountMode === undefined &&
      input.modelSelection.instanceId === mainInstanceId
        ? spareSelection
        : input.modelSelection,
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({ ...create({ _tag: "pinned", accountKey: mainKey }), poolId });
    yield* orchestrator.dispatch(send);
    const parentRun = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:account-switching"),
      parentThreadId: threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      modelSelection: mainSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const parent = yield* projections.getThreadProjection(threadId);
    const task = parent.subagents[0]!;
    const child = yield* projections.getThreadProjection(task.childThreadId!);
    assert.deepEqual(parent.thread.accountPool, { poolId, from: "thread" });
    assert.deepEqual(child.thread.accountPool, { poolId, from: "parent" });
    assert.deepEqual(parent.thread.modelSelection, mainSelection);
    assert.deepEqual(child.thread.modelSelection, spareSelection);
    assert.strictEqual(child.thread.providerInstanceId, spareInstanceId);
    assert.strictEqual(child.runs[0]?.providerInstanceId, spareInstanceId);
    assert.strictEqual(task.providerInstanceId, spareInstanceId);
    assert.deepEqual(task.modelSelection, spareSelection);
    assert.deepEqual(
      parent.contextTransfers.map((transfer) => transfer.targetProviderInstanceId),
      [spareInstanceId],
    );
    assert.deepEqual(planner.creates.at(-1), {
      modelSelection: mainSelection,
      accountMode: undefined,
    });
  }).pipe(withPlanner(planner));
});

it.effect("a refused new thread is not created", () => {
  const planner = stubPlanner({
    create: Effect.fail(
      new AccountSwitchRefusedError({
        reason: "notSignedInHere",
        accountLabel: "Work",
        provider: "codex",
      }),
    ),
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const error = yield* Effect.flip(
      orchestrator.dispatch(create({ _tag: "pinned", accountKey: workKey })),
    );
    assert.strictEqual(error._tag, "OrchestratorDispatchError");
    assert.strictEqual(
      error._tag === "OrchestratorDispatchError" ? error.cause : null,
      "Work is not signed in on this machine.",
    );
    assert.isNull(yield* orchestrator.getThreadShell(threadId));
  }).pipe(withPlanner(planner));
});

const setMode = (accountMode: ThreadAccountMode) =>
  ({
    type: "thread.account-mode.set",
    commandId: CommandId.make(`account-mode:${accountMode._tag}`),
    threadId,
    accountMode,
  }) as const;

it.effect("a pin outside the pool is rejected and the previous mode is kept", () => {
  const planner = stubPlanner({
    validate: Effect.fail(
      new AccountSwitchRefusedError({
        reason: "outsidePool",
        accountLabel: "Work",
        provider: "codex",
      }),
    ),
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(dueReturn));
    const pin: ThreadAccountMode = { _tag: "pinned", accountKey: workKey };
    const error = yield* Effect.flip(orchestrator.dispatch(setMode(pin)));
    assert.strictEqual(error._tag, "OrchestratorDispatchError");
    assert.strictEqual(
      error._tag === "OrchestratorDispatchError" ? error.cause : null,
      "Work is not in this thread's pool.",
    );
    assert.deepEqual(planner.validated, [{ modelSelection: mainSelection, mode: pin }]);
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, dueReturn);
  }).pipe(withPlanner(planner));
});

it.effect("a pin the planner accepts is recorded", () => {
  const planner = stubPlanner({});
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    const pin: ThreadAccountMode = { _tag: "pinned", accountKey: spareKey };
    yield* orchestrator.dispatch(setMode(pin));
    assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.accountMode, pin);
  }).pipe(withPlanner(planner));
});

it.effect.each(["thread.account-choice.set", "thread.account-mode.set"] as const)(
  "%s replans a waiting first message on the selected account immediately",
  (type) => {
    const wait = {
      reason: "signedOut",
      accountKey: mainKey,
      until: null,
      canSpendKept: false,
    } as const;
    const assignPool = { poolId: switchRecord.poolKey, from: "account" } as const;
    const planner = stubPlanner({
      turnStarts: [
        { _tag: "wait", wait, assignPool },
        { ...moveToSpare, clearsMode: false, canStay: false },
      ],
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(create());
      yield* orchestrator.dispatch(send);
      const before = yield* readThread;
      assert.deepEqual(before.turnStartRunIds, []);
      assert.deepEqual(before.projection.thread.accountPool, assignPool);
      const first = before.projection.runs[0]!;
      assert.deepEqual(first.accountWait, wait);
      const choice = { _tag: "picked", accountKey: spareKey } as const;
      const accountMode = { _tag: "pinned", accountKey: spareKey } as const;
      const commandId = CommandId.make("choose:other");
      yield* orchestrator.dispatch(
        type === "thread.account-choice.set"
          ? { threadId, commandId, type, choice }
          : { threadId, commandId, type, accountMode },
      );
      assert.deepEqual(
        planner.turnStarts.map(({ run }) => run.id),
        [first.id, first.id],
      );
      assert.deepEqual(
        planner.turnStarts[1]!.thread.thread.accountChoice,
        type === "thread.account-choice.set" ? choice : accountMode,
      );
      const resumed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        resumed.runs.map((run) => [run.id, run.status, run.providerInstanceId, run.accountWait]),
        [[first.id, "starting", spareInstanceId, undefined]],
      );
      assert.deepEqual(resumed.thread.modelSelection, spareSelection);
    }).pipe(withPlanner(planner));
  },
);

it.effect("a queued run decides its account when it leaves the queue", () => {
  const planner = stubPlanner({
    turnStarts: [{ _tag: "stay" }, { ...moveToSpare, launchInstanceId: mainInstanceId }],
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* orchestrator.dispatch(create(dueReturn));
    yield* orchestrator.dispatch(send);
    yield* orchestrator.dispatch({
      ...send,
      commandId: CommandId.make("send:queued"),
      messageId: MessageId.make("message:queued"),
      text: "Then this",
      dispatchMode: { type: "queue_after_active" },
    });
    assert.lengthOf(planner.turnStarts, 1);
    const [active, queued] = (yield* projections.getThreadProjection(threadId)).runs;
    assert.strictEqual(queued!.status, "queued");

    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt:active"),
      threadId,
      runId: active!.id,
    });
    yield* orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("start:queued"),
      threadId,
      runId: queued!.id,
    });

    const projection = yield* projections.getThreadProjection(threadId);
    const started = projection.runs.find((run) => run.id === queued!.id)!;
    assert.strictEqual(started.providerInstanceId, spareInstanceId);
    assert.lengthOf(planner.turnStarts, 2);
    assert.strictEqual(planner.turnStarts[1]!.run.id, queued!.id);
    assert.deepEqual(
      (yield* outbox.listByCommandId(
        CommandId.make(`command:system:start-queued:${queued!.id}`),
      )).flatMap((effect) =>
        effect.request.type === "provider-turn.start" ? [effect.request.runId] : [],
      ),
      [queued!.id],
    );
    assert.deepEqual(projection.thread.accountMode, { _tag: "automatic" });
    assert.strictEqual(projection.thread.launchInstanceId, mainInstanceId);
    const runItems = projection.turnItems
      .filter((item) => item.runId === queued!.id)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    assert.deepEqual(
      runItems.map((item) => item.type),
      ["account_switch", "handoff", "user_message"],
    );
    const switchItem = runItems[0]!;
    assert.deepEqual(switchItem.type === "account_switch" && switchItem.switch, {
      ...switchRecord,
      runId: queued!.id,
      method: "summaryHandoff",
    });
  }).pipe(withPlanner(planner));
});

it.effect(
  "a queued run the planner refuses fails with its message and starts no provider turn",
  () => {
    const planner = stubPlanner({
      turnStarts: [
        { _tag: "stay" },
        {
          _tag: "refuse",
          error: new AccountSwitchRefusedError({
            reason: "signInMismatch",
            accountLabel: null,
            provider: "codex",
          }),
        },
      ],
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.dispatch(create());
      yield* orchestrator.dispatch(send);
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make("send:queued"),
        messageId: MessageId.make("message:queued"),
        text: "Then this",
        dispatchMode: { type: "queue_after_active" },
      });
      const [active, queued] = (yield* projections.getThreadProjection(threadId)).runs;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:active"),
        threadId,
        runId: active!.id,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("start:queued"),
        threadId,
        runId: queued!.id,
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const failed = projection.runs.find((run) => run.id === queued!.id)!;
      assert.strictEqual(failed.status, "failed");
      assert.strictEqual(failed.providerInstanceId, mainInstanceId);
      assert.deepEqual(
        yield* outbox.listByCommandId(CommandId.make(`command:system:start-queued:${queued!.id}`)),
        [],
      );
      const errors = projection.turnItems.flatMap((item) =>
        item.runId === queued!.id && item.type === "error" ? [item] : [],
      );
      assert.deepEqual(
        errors.map((item) => [item.title, item.failure.message]),
        [
          [
            "Turn failed to start",
            "this Codex account is signed in as a different account on this machine. Sign in to this Codex account again in Settings → Accounts.",
          ],
        ],
      );
      assert.isFalse(projection.turnItems.some((item) => item.type === "account_switch"));
    }).pipe(withPlanner(planner));
  },
);

it.effect("a refused login fails the first queued message and holds the rest", () => {
  const refuse: TurnStartDecision = {
    _tag: "refuse",
    error: new AccountSwitchRefusedError({
      reason: "signInMismatch",
      accountLabel: "Main",
      provider: "codex",
    }),
  };
  const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, refuse, refuse, refuse, refuse] });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const events = yield* EventSink.EventSinkV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    for (const name of ["first", "second", "third"]) {
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make(`send:queued:${name}`),
        messageId: MessageId.make(`message:queued:${name}`),
        text: name,
        dispatchMode: { type: "queue_after_active" },
      });
    }
    const [active, , , third] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        {
          id: EventId.make("event:active-completed"),
          type: "run.updated",
          threadId,
          runId: active!.id,
          occurredAt: now,
          payload: { ...active!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.streamStoredEvents.pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.runId === third!.id &&
          (event.payload.queueHeld === true || event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map((run) => [run.status, run.queueHeld === true]),
      [
        ["completed", false],
        ["failed", false],
        ["queued", true],
        ["queued", true],
      ],
    );
  }).pipe(withPlanner(planner));
});

it.effect.each([
  { name: "an immediate send stays on its account", queued: false, canStay: true },
  { name: "a queued run stays on its account", queued: true, canStay: true },
  { name: "a mandatory move waits for background work to finish", queued: false, canStay: false },
])("while the session runs background work, $name", ({ queued, canStay }) => {
  const planner = stubPlanner({
    turnStarts: [{ _tag: "stay" }, { ...moveToSpare, canStay }, { ...moveToSpare, canStay }],
  });
  return Effect.gen(function* () {
    nativeSwitch.codex = true;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    yield* orchestrator.dispatch(create(dueReturn));
    yield* orchestrator.dispatch(send);
    const started = yield* orchestrator.getThreadProjection(threadId);
    const [first] = started.runs;
    yield* sessions.open({
      threadId,
      providerSessionId: started.providerThreads[0]!.providerSessionId!,
      modelSelection: mainSelection,
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    const next = {
      ...send,
      commandId: CommandId.make("send:next"),
      messageId: MessageId.make("message:next"),
      text: "And now this",
    } as const;
    if (queued) {
      yield* orchestrator.dispatch({ ...next, dispatchMode: { type: "queue_after_active" } });
    }
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt:first"),
      threadId,
      runId: first!.id,
    });
    if (queued) {
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:next"),
        threadId,
      });
    } else {
      yield* orchestrator.dispatch(next);
    }
    if (!canStay) {
      const waiting = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      assert.strictEqual(waiting.status, "queued");
      assert.isUndefined(waiting.queueHeld);
      assert.deepEqual(waiting.accountWait, {
        reason: "backgroundWork",
        accountKey: mainKey,
        until: null,
        canSpendKept: false,
      });
      backgroundRunning = false;
      yield* orchestrator.resumeQueuedRuns;
      const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      assert.strictEqual(resumed.status, "starting");
      assert.strictEqual(resumed.providerInstanceId, spareInstanceId);
      assert.isUndefined(resumed.accountWait);
      return;
    }

    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(planner.turnStarts, 2);
    const run = projection.runs.find((candidate) => candidate.id !== first!.id)!;
    assert.strictEqual(run.status, "starting");
    assert.strictEqual(run.providerInstanceId, mainInstanceId);
    assert.deepEqual(projection.thread.modelSelection, mainSelection);
    assert.deepEqual(projection.thread.accountMode, dueReturn);
    assert.isFalse(projection.turnItems.some((item) => item.type === "account_switch"));
  }).pipe(Effect.scoped, withPlanner(planner, layerSharedHistory));
});

it.effect(
  "a Claude move on a shared continuation key still hands the conversation over by summary",
  () => {
    const planner = stubPlanner({
      turnStarts: [
        { _tag: "stay" },
        { ...moveToSpare, record: { ...switchRecord, provider: "claudeAgent" } as const },
      ],
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* orchestrator.dispatch(create(dueReturn));
      yield* orchestrator.dispatch(send);
      const started = yield* orchestrator.getThreadProjection(threadId);
      const [first] = started.runs;
      yield* sessions.open({
        threadId,
        providerSessionId: started.providerThreads[0]!.providerSessionId!,
        modelSelection: mainSelection,
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:first"),
        threadId,
        runId: first!.id,
      });
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make("send:second"),
        messageId: MessageId.make("message:second"),
        text: "And now this",
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const second = projection.runs.find((run) => run.id !== first!.id)!;
      assert.strictEqual(second.providerInstanceId, spareInstanceId);
      const runItems = projection.turnItems
        .filter((item) => item.runId === second.id)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      assert.deepEqual(
        runItems.map((item) => item.type),
        ["account_switch", "handoff", "user_message"],
      );
      const switchItem = runItems[0]!;
      assert.strictEqual(
        switchItem.type === "account_switch" && switchItem.switch.method,
        "summaryHandoff",
      );
    }).pipe(Effect.scoped, withPlanner(planner, layerSharedHistory));
  },
);

it.effect.each([
  { name: "an immediate send", queued: false },
  { name: "a queued message", queued: true },
])(
  "$name the planner leaves on its account still hands over by summary when the picked account shares a home",
  ({ queued }) => {
    const planner = stubPlanner({});
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* orchestrator.dispatch(create());
      yield* orchestrator.dispatch(send);
      const started = yield* orchestrator.getThreadProjection(threadId);
      const [first] = started.runs;
      yield* sessions.open({
        threadId,
        providerSessionId: started.providerThreads[0]!.providerSessionId!,
        modelSelection: mainSelection,
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      });
      const picked = {
        ...send,
        commandId: CommandId.make("send:picked"),
        messageId: MessageId.make("message:picked"),
        text: "On the other account",
        modelSelection: spareSelection,
      } as const;
      if (queued) {
        yield* orchestrator.dispatch({ ...picked, dispatchMode: { type: "queue_after_active" } });
      }
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt:first"),
        threadId,
        runId: first!.id,
      });
      if (queued) {
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume:picked"),
          threadId,
        });
      } else {
        yield* orchestrator.dispatch(picked);
      }

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const second = projection.runs.find((run) => run.id !== first!.id)!;
      assert.strictEqual(second.providerInstanceId, spareInstanceId);
      const runItems = projection.turnItems
        .filter((item) => item.runId === second.id)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      assert.deepEqual(
        runItems.map((item) => item.type),
        ["handoff", "user_message"],
      );
    }).pipe(Effect.scoped, withPlanner(planner, layerSharedHistory));
  },
);

it.effect.each([
  { name: "an immediate wake", queued: false },
  { name: "a queued wake", queued: true },
])("$name of buffered provider output stays on the account that holds it", ({ queued }) => {
  const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, moveToSpare] });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(dueReturn));
    yield* orchestrator.dispatch(send);
    const [first] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const wake = {
      ...send,
      commandId: CommandId.make("send:wake"),
      messageId: MessageId.make("message:wake"),
      text: "The command finished",
      createdBy: "agent",
      creationSource: "provider",
      notification: {
        source: { kind: "background_task" },
        outcome: "updated",
        summary: "Finished",
      },
    } as const;
    const queuedWake = { ...wake, dispatchMode: { type: "queue_after_active" } } as const;
    if (queued) yield* orchestrator.dispatch(queuedWake);
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt:first"),
      threadId,
      runId: first!.id,
    });
    if (queued) {
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:wake"),
        threadId,
      });
    } else {
      yield* orchestrator.dispatch(queuedWake);
    }

    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id !== first!.id)!;
    assert.strictEqual(run.status, "starting");
    assert.strictEqual(run.providerInstanceId, mainInstanceId);
    assert.lengthOf(planner.turnStarts, 1);
    assert.deepEqual(projection.thread.modelSelection, mainSelection);
    assert.deepEqual(projection.thread.accountMode, dueReturn);
    assert.isFalse(projection.turnItems.some((item) => item.type === "account_switch"));
  }).pipe(withPlanner(planner));
});

const limitContinuation = {
  type: "message.dispatch",
  commandId: CommandId.make("limit-cross-account:continue"),
  messageId: MessageId.make("limit-cross-account:continue"),
  threadId,
  text: "Continue where you left off.",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "server",
} as const;

const failRun = Effect.fn(function* (failureClass: "usage_limit" | "provider_error") {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (candidate) => candidate.status === "starting",
  )!;
  const now = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make(`event:limit-cross-account:error:${run.id}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:limit-cross-account:error:${run.id}`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 50,
      status: "failed",
      title: "Usage limit reached",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "error",
      failure: {
        class: failureClass,
        message: failureClass === "usage_limit" ? "Plan limit reached." : "Invalid input.",
        code: failureClass === "usage_limit" ? "usageLimitExceeded" : "invalid_input",
        retryable: null,
      },
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:limit-cross-account:run-failed:${run.id}`),
    type: "run.updated",
    threadId,
    occurredAt: now,
    payload: { ...run, status: "failed", completedAt: now },
  });
  return run;
});

const failWithUsageLimit = failRun("usage_limit");

it.effect("a failure too old to continue does not reserve the next available account", () => {
  let decision: TurnStartDecision = { _tag: "stay" };
  const planner: AccountTurnPlanner["Service"] = {
    ...stubPlanner({}).service,
    planTurnStart: () => Effect.succeed(decision),
  };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const failed = yield* failWithUsageLimit;
    yield* TestClock.adjust("25 hours");
    decision = {
      _tag: "wait",
      wait: {
        reason: "limit",
        accountKey: mainKey,
        until: DateTime.add(yield* DateTime.now, { seconds: 10 }),
        canSpendKept: false,
      },
    };
    const messageId = MessageId.make("message:after-limit");
    yield* orchestrator.dispatch({
      ...send,
      commandId: CommandId.make("send:after-limit"),
      messageId,
    });
    const projection = orchestrator.getThreadProjection(threadId);
    assert.deepEqual((yield* projection).runs[1]?.accountWait, decision.wait);
    yield* Layer.build(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(Scheduler.layer),
        Layer.provide(ServerSettings.layerTest({ autoResumeLimitedThreads: false })),
      ),
    );
    yield* TestClock.adjust("5 seconds");
    decision = moveToSpare;
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(
      (yield* projection).runs.map((run) => [
        run.userMessageId,
        run.status,
        run.providerInstanceId,
      ]),
      [
        [failed.userMessageId, "failed", mainInstanceId],
        [messageId, "starting", spareInstanceId],
      ],
    );
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
  );
});

it.effect.each([
  { account: "none", decision: { _tag: "stay" }, status: "queued", held: true, settledAfter: true },
  { account: "spare", decision: moveToSpare, status: "starting", held: false, settledAfter: false },
] as const)(
  "a delegated result on a settled, limited thread with account $account is $status",
  ({ decision, status, held, settledAfter }) => {
    let current: TurnStartDecision = { _tag: "stay" };
    const planner: AccountTurnPlanner["Service"] = {
      ...stubPlanner({}).service,
      planTurnStart: () => Effect.succeed(current),
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(create());
      yield* orchestrator.dispatch(send);
      const failed = yield* failWithUsageLimit;
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle:limited"),
        threadId,
      });
      current = decision;
      const messageId = MessageId.make("message:delegated-result");
      const events = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* events.write({
        events: [
          {
            id: EventId.make("event:delegated-result:open"),
            type: "run.updated",
            threadId,
            runId: failed.id,
            occurredAt: now,
            payload: {
              ...failed,
              status: "failed",
              completedAt: now,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds: [] },
              },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        ...send,
        commandId: CommandId.make("send:delegated-result"),
        messageId,
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: { parentRunId: failed.id, generation: 1, taskIds: [] },
      });
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((candidate) => candidate.userMessageId === messageId);
      assert.strictEqual(run?.status, status);
      assert.strictEqual(run?.queueHeld === true, held);
      assert.strictEqual(thread.settledOverride === "settled", settledAfter);
    }).pipe(
      Effect.provide(layerTest),
      Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
    );
  },
);

it.effect("a limited turn waits and continues ahead of an already queued message", () => {
  const wait = {
    reason: "limit",
    accountKey: mainKey,
    until: DateTime.makeUnsafe(10_000),
    canSpendKept: false,
  } as const;
  let decision: TurnStartDecision = { _tag: "stay" };
  const planner: AccountTurnPlanner["Service"] = {
    ...stubPlanner({}).service,
    planTurnStart: () => Effect.succeed(decision),
  };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = orchestrator.getThreadProjection(threadId);
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const later = MessageId.make("message:later");
    yield* orchestrator.dispatch({
      ...send,
      commandId: CommandId.make("send:later"),
      messageId: later,
      text: "Do this next",
      dispatchMode: { type: "queue_after_active" },
    });
    const failed = yield* failWithUsageLimit;
    const queued = (yield* projection).runs.find((run) => run.userMessageId === later);
    assert.isDefined(queued);
    assert.strictEqual(queued.status, "queued");
    decision = {
      _tag: "wait",
      wait,
      assignPool: { poolId: switchRecord.poolKey, from: "account" },
    };
    yield* Layer.build(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(Scheduler.layer),
        Layer.provide(ServerSettings.layerTest({ accountSwitching: { automatic: false } })),
      ),
    );
    yield* TestClock.adjust("5 seconds");
    const waiting = yield* projection;
    const continuation = waiting.runs.find(
      (run) => run.usageLimitContinuationOfRunId === failed.id,
    );
    assert.isDefined(continuation);
    assert.deepEqual(continuation.accountWait, wait);
    assert.isUndefined(continuation.queueHeld);
    assert.deepEqual(
      waiting.runs.map((run) => [run.id, run.status, run.queuePosition]),
      [
        [failed.id, "failed", null],
        [queued.id, "queued", lastQueuePosition(2)],
        [continuation.id, "queued", 1],
      ],
    );
    decision = { _tag: "stay" };
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(
      (yield* projection).runs.map((run) => [run.id, run.status, run.accountWait]),
      [
        [failed.id, "failed", undefined],
        [queued.id, "queued", undefined],
        [continuation.id, "starting", undefined],
      ],
    );
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
  );
});

it.effect("a second limit queues the continuation and a later retry resumes the same run", () => {
  const wait = {
    reason: "limit",
    accountKey: spareKey,
    until: DateTime.makeUnsafe(60_000),
    canSpendKept: false,
  } as const;
  const planner = stubPlanner({
    turnStarts: [
      { _tag: "stay" },
      {
        ...moveToSpare,
        record: { ...switchRecord, reason: "limited", cause: "limitedMidTurn" } as const,
      },
      { _tag: "wait", wait },
      { _tag: "stay" },
    ],
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const first = yield* failWithUsageLimit;
    yield* orchestrator.dispatch({ ...limitContinuation, usageLimitContinuationOfRunId: first.id });
    const second = yield* failWithUsageLimit;
    assert.strictEqual(second.providerInstanceId, spareInstanceId);
    const continuation = {
      ...limitContinuation,
      commandId: CommandId.make("continue:second"),
      messageId: MessageId.make("message:second"),
      usageLimitContinuationOfRunId: second.id,
    };
    yield* orchestrator.dispatch(continuation);
    const waiting = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      waiting.runs.map((run) => [run.status, run.usageLimitContinuationOfRunId, run.accountWait]),
      [
        ["failed", undefined, undefined],
        ["failed", first.id, undefined],
        ["queued", second.id, wait],
      ],
    );
    assert.isUndefined(waiting.runs[2]!.queueHeld);
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.accountWait, wait);
    assert.strictEqual(shell?.status, "queued");
    assert.strictEqual(ProjectionStore.threadShellFromProjection(waiting).status, "queued");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.deepEqual(
      yield* projections.getLimitRecoveryCandidates({
        now: yield* DateTime.now,
        autoResume: true,
        snooze: false,
        crossAccount: true,
      }),
      [],
    );
    assert.deepEqual(
      yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(continuation.commandId),
      [],
    );
    yield* orchestrator.dispatch({
      type: "queue.resume",
      threadId,
      commandId: CommandId.make("retry:second"),
    });
    const resumed = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      resumed.runs.map((run) => [run.status, run.providerInstanceId, run.accountWait]),
      [
        ["failed", mainInstanceId, undefined],
        ["failed", spareInstanceId, undefined],
        ["starting", spareInstanceId, undefined],
      ],
    );
    assert.deepEqual(
      planner.turnStarts.map(({ run }) => run.usageLimitContinuationOfRunId),
      [undefined, first.id, second.id, second.id],
    );
  }).pipe(withPlanner(planner));
});

it.effect("a provider error cannot trigger an account continuation", () => {
  const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, moveToSpare] });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const failed = yield* failRun("provider_error");
    yield* orchestrator.dispatch({
      ...limitContinuation,
      usageLimitContinuationOfRunId: failed.id,
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(projection.thread.modelSelection, mainSelection);
    assert.deepEqual(
      projection.runs.map((run) => [run.id, run.status, run.providerInstanceId, run.accountWait]),
      [[failed.id, "failed", mainInstanceId, undefined]],
    );
    assert.lengthOf(planner.turnStarts, 1);
  }).pipe(withPlanner(planner));
});

it.effect("a usage-limit continuation the planner moves runs on the other account unarmed", () => {
  const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, moveToSpare, moveToSpare] });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const failed = yield* failWithUsageLimit;
    assert.isUndefined((yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery);

    yield* orchestrator.dispatch({
      ...limitContinuation,
      usageLimitContinuationOfRunId: failed.id,
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 2);
    const continued = projection.runs.find((run) => run.id !== failed.id)!;
    assert.strictEqual(continued.providerInstanceId, spareInstanceId);
    assert.strictEqual(continued.usageLimitContinuationOfRunId, failed.id);
    assert.isTrue(
      projection.turnItems.some(
        (item) => item.type === "account_switch" && item.runId === continued.id,
      ),
    );
    assert.strictEqual(planner.turnStarts[1]!.run.usageLimitContinuationOfRunId, failed.id);
  }).pipe(withPlanner(planner));
});

it.effect(
  "a usage-limit continuation of a run the user stopped is not moved to another account",
  () => {
    const planner = stubPlanner({ turnStarts: [{ _tag: "stay" }, moveToSpare, moveToSpare] });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* orchestrator.dispatch(create());
      yield* orchestrator.dispatch(send);
      const failed = yield* failWithUsageLimit;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:limit-cross-account:stop"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:limit-cross-account:stop"),
          threadId,
          runId: failed.id,
          nodeId: failed.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 51,
          status: "completed",
          title: "Interrupt requested",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          message: "Stopped by user",
        },
      });

      yield* orchestrator.dispatch({
        ...limitContinuation,
        usageLimitContinuationOfRunId: failed.id,
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(projection.runs, 1);
    }).pipe(withPlanner(planner));
  },
);

it.effect("a usage-limit continuation the planner keeps in place is not sent unarmed", () => {
  const planner = stubPlanner({});
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create());
    yield* orchestrator.dispatch(send);
    const failed = yield* failWithUsageLimit;

    yield* orchestrator.dispatch({
      ...limitContinuation,
      usageLimitContinuationOfRunId: failed.id,
    });

    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 1);
    assert.strictEqual(projection.runs[0]!.id, failed.id);
  }).pipe(withPlanner(planner));
});

it.effect.each([
  {
    name: "a session both accounts ran belongs to the one that ran it last",
    shared: true,
    expected: [
      { on: spareInstanceId, session: "codex", ranAtMinute: undefined },
      { on: spareInstanceId, session: "codex", ranAtMinute: 1 },
      { on: mainInstanceId, session: "codex", ranAtMinute: undefined },
    ],
  },
  {
    name: "an account that gets its thread back resumes its own older session",
    shared: false,
    expected: [
      { on: spareInstanceId, session: "codex_account_1", ranAtMinute: 1 },
      { on: mainInstanceId, session: "codex", ranAtMinute: 0 },
    ],
  },
  {
    name: "a delivered turn that failed hides the older one",
    shared: false,
    moves: false,
    failing: 2,
    expected: [
      { on: mainInstanceId, session: "codex", ranAtMinute: 0 },
      { on: mainInstanceId, session: "codex", ranAtMinute: undefined },
      { on: mainInstanceId, session: "codex", ranAtMinute: 2 },
    ],
  },
])("a resume says when the same account last ran the session: $name", (testCase) =>
  Effect.gen(function* () {
    const { shared, expected, moves = true, failing } = testCase;
    nativeSwitch.codex = shared;
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const resumes: Array<{ on: string; session: string; ranAtMinute: number | undefined }> = [];
    const adapterFor = (
      instanceId: ProviderInstanceId,
    ): ProviderAdapter.ProviderAdapter["Service"] => {
      const adapter = makeCapturingCodexAdapter(captured, {
        response: "Done",
        modelSelection: { ...mainSelection, instanceId },
      });
      return {
        ...adapter,
        instanceId,
        openSession: (input) =>
          Effect.map(adapter.openSession(input), (session) => ({
            ...session,
            instanceId,
            providerSession: { ...session.providerSession, providerInstanceId: instanceId },
            events: Stream.map(session.events, (event) =>
              event.type === "turn.terminal" && event.runOrdinal === failing
                ? {
                    ...event,
                    status: "failed" as const,
                    failureItemOrdinal: event.runOrdinal * 100 + 2,
                    failure: {
                      class: "provider_error" as const,
                      message: "Failed midway",
                      code: null,
                      retryable: null,
                    },
                  }
                : event,
            ),
            ensureThread: (threadInput) =>
              Effect.map(session.ensureThread(threadInput), (thread) => ({
                ...thread,
                providerInstanceId: instanceId,
                nativeThreadRef: { driver: codexDriver, nativeId: instanceId, strength: "strong" },
              })),
            resumeThread: (resume) => {
              const at = resume.sameAccountRanAt;
              resumes.push({
                on: instanceId,
                session: resume.providerThread.nativeThreadRef?.nativeId ?? "none",
                ranAtMinute: at === undefined ? undefined : DateTime.toEpochMillis(at) / 60_000,
              });
              return session.resumeThread(resume);
            },
          })),
      };
    };
    const registry = ProviderAdapterRegistry.layerFromAdapters([
      adapterFor(mainInstanceId),
      adapterFor(spareInstanceId),
    ]);
    const planner = stubPlanner({
      turnStarts: moves
        ? [
            { _tag: "stay" },
            moveToSpare,
            { _tag: "stay" },
            { ...moveToSpare, modelSelection: mainSelection },
          ]
        : [],
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* orchestrator.dispatch(create());
      for (const turn of [1, 2, 3, 4]) {
        yield* orchestrator.dispatch({
          ...send,
          commandId: CommandId.make(`send:${turn}`),
          messageId: MessageId.make(`message:${turn}`),
        });
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === turn &&
              event.payload.status === (turn === failing ? "failed" : "completed"),
          ),
          Stream.runHead,
        );
        yield* sessions.closeInstance(mainInstanceId);
        yield* sessions.closeInstance(spareInstanceId);
        yield* TestClock.adjust("1 minute");
      }
      assert.deepEqual(resumes, expected);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "account-switching" },
          shared ? sharingHistory(registry) : registry,
          { databaseLayer: layerDatabase },
        ),
      ),
      Effect.provideService(AccountTurnPlannerSlot, { current: planner.service }),
    );
  }),
);
