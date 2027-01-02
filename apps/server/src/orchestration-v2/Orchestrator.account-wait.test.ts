import { assert, it } from "@effect/vitest";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import { AccountKey } from "@t3tools/contracts/accounts";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { presentThreadShell } from "../../../../packages/client-runtime/src/state/models.ts";
import { deriveThreadRuntime } from "../../../../packages/client-runtime/src/state/threadExecution.ts";
import { resolveThreadListStatus } from "../../../../packages/client-runtime/src/state/threadStatus.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  AccountTurnPlannerSlot,
  type TurnStartDecision,
  type TurnStartInput,
} from "../accounts/switching/AccountTurnPlanner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CoordinatorFreshStart from "../mcp/toolkits/coordinator/freshStart.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { lastQueuePosition } from "./QueuedRunOrder.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";

const threadId = ThreadId.make("thread:account-wait");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const runtime = (
  databaseLayer: Layer.Layer<SqlClient.SqlClient> | typeof SqlitePersistence.layerMemory,
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "account-wait" },
    ProviderAdapterRegistry.layerSingle({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("Unexpected provider session"),
    } as ProviderAdapter.ProviderAdapter["Service"]),
    { runEffectWorker: false, databaseLayer },
  );
const send = {
  type: "message.dispatch",
  commandId: CommandId.make("send:first"),
  threadId,
  messageId: MessageId.make("message:first"),
  text: "First",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
} as const;
const later = {
  ...send,
  commandId: CommandId.make("send:later"),
  messageId: MessageId.make("message:later"),
  text: "Later",
};
const wait = {
  reason: "limit",
  until: DateTime.makeUnsafe(10_000),
  accountKey: AccountKey.make("account:main"),
  canSpendKept: true,
} as const;

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const slot = yield* AccountTurnPlannerSlot;
  const plans: TurnStartInput[] = [];
  let decision: TurnStartDecision = { _tag: "wait", wait };
  slot.current = {
    planThreadCreate: (input) => {
      assert.deepEqual(input.modelSelection, modelSelection);
      return Effect.succeed({ modelSelection, accountMode: undefined });
    },
    validateAccountMode: () => Effect.die("Unexpected account mode"),
    planTurnStart: (input) => {
      assert.strictEqual(input.thread.thread.id, threadId);
      assert.deepEqual(input.run.modelSelection, modelSelection);
      assert.include(["First", "Edited", "Later"], input.run.message.text);
      plans.push(input);
      return Effect.succeed(decision);
    },
  };
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:wait"),
    threadId,
    projectId: ProjectId.make("project:wait"),
    title: "Waiting",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const projection = orchestrator.getThreadProjection(threadId);
  const starts = (run: OrchestrationV2Run) =>
    outbox
      .listByCommandId(CommandId.make(`command:system:start-queued:${run.id}`))
      .pipe(Effect.map((effects) => effects.map((effect) => effect.request)));
  return {
    orchestrator,
    projection,
    outbox,
    plans,
    starts,
    decide: (next: TurnStartDecision) => {
      decision = next;
    },
  };
});
const provide = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(
    Effect.provide(runtime(SqlitePersistence.layerMemory)),
    Effect.provideService(AccountTurnPlannerSlot, { current: null }),
  );

it.effect.each(["emptyPool", "pinnedLimit"] as const)(
  "a message waiting on %s shows as waiting, never as working, failed or not sent",
  (reason) =>
    Effect.gen(function* () {
      const { orchestrator, projection, decide } = yield* setup;
      decide({ _tag: "wait", wait: { ...wait, reason } });
      yield* orchestrator.dispatch(send);
      const stored = yield* projection;
      // No sent-message item exists until it starts, so there is nothing to mark "Not sent".
      assert.deepEqual(stored.turnItems, []);
      const runtime = deriveThreadRuntime(stored);
      assert.strictEqual(runtime?.status, "idle");
      assert.isNull(runtime?.activeRunId);
      assert.isNull(runtime?.lastError ?? null);
      const shell = yield* orchestrator.getThreadShell(threadId);
      assert.strictEqual(
        resolveThreadListStatus(presentThreadShell(EnvironmentId.make("local"), shell!)),
        "waiting",
      );
    }).pipe(provide),
);

it.effect("an idle-only message is refused, not queued, while the account waits", () =>
  Effect.gen(function* () {
    const { orchestrator, projection, decide } = yield* setup;
    const idleOnly = (message: typeof send | typeof later) =>
      orchestrator
        .dispatch({ ...message, freshContext: true })
        .pipe(Effect.provideService(Orchestrator.OnlyIfIdleSince, wait.until));
    const refused = yield* idleOnly(send).pipe(Effect.flip);
    assert.strictEqual(refused._tag, "OrchestratorThreadRunActiveError");
    assert.deepEqual((yield* projection).runs, []);

    decide({ _tag: "stay" });
    yield* idleOnly(later);
    assert.deepEqual(
      (yield* projection).runs.map((run) => [run.userMessageId, run.status]),
      [[later.messageId, "starting"]],
    );
  }).pipe(provide),
);

it.effect(
  "a direct wait keeps the edited prompt ahead of later messages and starts only once",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projection, outbox, plans, decide, starts } = yield* setup;
      yield* orchestrator.dispatch(send);
      const [first] = (yield* projection).runs;
      assert.strictEqual(first!.status, "queued");
      assert.deepEqual(first!.accountWait, wait);
      assert.isUndefined(first!.queueHeld);
      assert.deepEqual(
        (yield* projection).messages.map(({ text }) => text),
        ["First"],
      );
      assert.deepEqual(yield* outbox.listByCommandId(send.commandId), []);
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        threadId,
        commandId: CommandId.make("edit:first"),
        runId: first!.id,
        text: "Edited",
      });
      yield* orchestrator.dispatch(later);
      assert.deepEqual(
        (yield* projection).runs.map((run) => [
          run.userMessageId,
          run.status,
          run.queuePosition,
          run.accountWait,
        ]),
        [
          [send.messageId, "queued", lastQueuePosition(1), wait],
          [later.messageId, "queued", lastQueuePosition(2), undefined],
        ],
      );
      assert.deepEqual(yield* outbox.listByCommandId(later.commandId), []);
      decide({ _tag: "stay" });
      yield* Effect.all(
        [
          orchestrator.resumeAccountWait(threadId),
          orchestrator.dispatch({
            type: "queue.resume",
            threadId,
            commandId: CommandId.make("retry"),
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(plans.at(-1)!.run.message.text, "Edited");
      assert.deepEqual(
        (yield* projection).runs.map((run) => [run.userMessageId, run.status, run.accountWait]),
        [
          [send.messageId, "starting", undefined],
          [later.messageId, "queued", undefined],
        ],
      );
      assert.deepEqual(yield* starts(first!), [{ type: "provider-turn.start", runId: first!.id }]);
    }).pipe(provide),
);

it.effect("a waiting message consumes the fork's pending merge-back only when it starts", () =>
  Effect.gen(function* () {
    const { orchestrator, projection, outbox, decide, starts } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const fork = ThreadId.make("thread:fork");
    const provider = makeProviderThread(fork, ProviderThreadId.make("provider:fork"), now);
    const run = makeRun(fork, RunId.make("run:fork"), now, { providerThreadId: provider.id });
    yield* sink.write({
      events: [
        threadCreatedEvent("event:fork", makeThread(fork, now)),
        providerThreadUpdatedEvent("event:provider", provider),
        runEvent("event:run", "run.created", run),
        turnItemUpdatedEvent(
          "event:result",
          makeTurnItem(fork, TurnItemId.make("item:fork"), now, {
            type: "assistant_message",
            runId: run.id,
            providerThreadId: provider.id,
            messageId: MessageId.make("message:fork"),
            text: "The fork found a faster solution.",
            streaming: false,
          }),
        ),
        {
          id: EventId.make("event:merge"),
          type: "context-transfer.created",
          threadId,
          occurredAt: now,
          payload: {
            id: ContextTransferId.make("transfer:merge"),
            type: "merge_back",
            sourceThreadId: fork,
            targetThreadId: threadId,
            sourcePoint: { threadId: fork, runId: run.id },
            basePoint: null,
            sourceProviderInstanceId: instanceId,
            targetProviderInstanceId: instanceId,
            targetRunId: null,
            status: "pending",
            resolution: null,
            createdBy: "user",
            error: null,
            createdAt: now,
            updatedAt: now,
            consumedAt: null,
          },
        },
      ],
    });
    yield* orchestrator.dispatch(send);
    const queued = yield* projection;
    assert.strictEqual(queued.runs[0]?.status, "queued");
    assert.deepEqual(queued.runs[0]?.accountWait, wait);
    assert.strictEqual(queued.contextTransfers[0]?.status, "pending");
    assert.deepEqual(yield* outbox.listByCommandId(send.commandId), []);
    yield* orchestrator.dispatch(later);
    decide({ _tag: "stay" });
    yield* orchestrator.resumeAccountWait(threadId);
    const started = yield* projection;
    const first = started.runs[0]!;
    assert.strictEqual(first.userMessageId, send.messageId);
    assert.strictEqual(first.status, "starting");
    assert.strictEqual(started.contextTransfers[0]?.status, "consumed");
    assert.strictEqual(started.contextTransfers[0]?.targetRunId, first.id);
    assert.strictEqual(started.contextHandoffs[0]?.id, first.contextHandoffId);
    assert.include(started.contextHandoffs[0]!.summaryText!, "The fork found a faster solution.");
    assert.deepEqual(yield* starts(first), [{ type: "provider-turn.start", runId: first.id }]);
  }).pipe(provide),
);

it.effect.each(["queue.resume", "queued-run.start"] as const)(
  "%s immediately replans an indefinite wait",
  (type) =>
    Effect.gen(function* () {
      const { orchestrator, projection, plans, decide, starts } = yield* setup;
      decide({ _tag: "wait", wait: { ...wait, reason: "signedOut", until: null } });
      yield* orchestrator.dispatch(send);
      const [first] = (yield* projection).runs;
      decide({ _tag: "stay" });
      yield* orchestrator.dispatch({
        threadId,
        commandId: CommandId.make("retry"),
        type,
        runId: first!.id,
      });
      assert.deepEqual(
        plans.map(({ run }) => run.id),
        [first!.id, first!.id],
      );
      assert.deepEqual(yield* starts(first!), [{ type: "provider-turn.start", runId: first!.id }]);
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.accountWait);
    }).pipe(provide),
);

it.effect(
  "cancelling the waiting head releases its successor and cannot revive the deleted prompt",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projection, decide, starts } = yield* setup;
      yield* orchestrator.dispatch(send);
      yield* orchestrator.dispatch(later);
      const [first, second] = (yield* projection).runs;
      decide({ _tag: "stay" });
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        threadId,
        commandId: CommandId.make("cancel:first"),
        runId: first!.id,
      });
      assert.deepEqual(
        (yield* projection).runs.map((run) => [run.status, run.accountWait]),
        [
          ["cancelled", undefined],
          ["starting", undefined],
        ],
      );
      assert.deepEqual(yield* starts(first!), []);
      assert.deepEqual(yield* starts(second!), [
        { type: "provider-turn.start", runId: second!.id },
      ]);
    }).pipe(provide),
);

const recoveryWorker = UsageLimitRecoveryWorker.layer.pipe(
  Layer.provide(Scheduler.layer),
  Layer.provide(ServerSettings.layerTest()),
);

it.effect(
  "moving a message ahead of an account wait lets it start first when an account returns",
  () =>
    Effect.gen(function* () {
      const { orchestrator, projection, decide, starts } = yield* setup;
      yield* orchestrator.dispatch(send);
      yield* orchestrator.dispatch(later);
      const [first, second] = (yield* projection).runs;
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("move:later"),
        threadId,
        runId: second!.id,
        beforeRunId: first!.id,
      });
      assert.deepEqual(
        (yield* projection).runs.map((run) => [
          run.userMessageId,
          run.queuePosition,
          run.accountWait,
        ]),
        [
          [send.messageId, lastQueuePosition(1), wait],
          [later.messageId, lastQueuePosition(1) - 1, undefined],
        ],
      );
      decide({ _tag: "stay" });
      yield* Layer.build(recoveryWorker);
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(yield* starts(second!), [
        { type: "provider-turn.start", runId: second!.id },
      ]);
      assert.deepEqual(yield* starts(first!), []);
      assert.deepEqual(
        (yield* projection).runs.map((run) => [run.userMessageId, run.status]),
        [
          [send.messageId, "queued"],
          [later.messageId, "starting"],
        ],
      );
    }).pipe(provide),
);

it.effect.each(["a new reading", "the recorded reset"])(
  "an unchanged account wait skips idle ticks and wakes on %s",
  (trigger) =>
    Effect.gen(function* () {
      const { orchestrator, plans, decide, projection } = yield* setup;
      const slot = yield* AccountTurnPlannerSlot;
      let limited = true;
      slot.current = {
        ...slot.current!,
        waitSnapshot: DateTime.now.pipe(
          Effect.map((readAt) => ({
            readAt,
            registry: {
              environmentId: EnvironmentId.make("local"),
              machineScope: "any" as const,
              accounts: [],
              pools: [],
              signIns: [],
            },
            book: emptyPoolBook(),
            providers: [],
            settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
            readings: [
              {
                accountKey: wait.accountKey,
                providerInstanceIds: [instanceId],
                windows: [],
                limitedUntil: limited ? DateTime.makeUnsafe(60_000) : null,
                activeSessions: 0,
                lastReadingAt: null,
              },
            ],
          })),
        ),
      };
      decide({ _tag: "wait", wait: { ...wait, until: DateTime.makeUnsafe(60_000) } });
      yield* orchestrator.dispatch(send);
      yield* Layer.build(recoveryWorker);
      yield* TestClock.adjust("20 seconds");
      assert.lengthOf(plans, 2);
      limited = trigger === "the recorded reset";
      decide({ _tag: "stay" });
      yield* TestClock.adjust(limited ? "40 seconds" : "5 seconds");
      assert.strictEqual((yield* projection).runs[0]?.status, "starting");
      assert.lengthOf(plans, 3);
    }).pipe(provide),
);

it.effect("a new runtime rediscovers the wait from storage and starts exactly at reset", () =>
  Effect.gen(function* () {
    const database = Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient);
    const { first, decide } = yield* Effect.gen(function* () {
      const { orchestrator, projection, decide } = yield* setup;
      yield* orchestrator.dispatch(send);
      return { first: (yield* projection).runs[0]!, decide };
    }).pipe(Effect.provide(runtime(database)));
    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const starts = outbox
        .listByCommandId(CommandId.make(`command:system:start-queued:${first.id}`))
        .pipe(Effect.map((effects) => effects.map((effect) => effect.request)));
      yield* recovery.reconcile("startup");
      const projection = orchestrator.getThreadProjection(threadId);
      assert.deepEqual((yield* projection).runs[0]?.accountWait, wait);
      const slot = yield* AccountTurnPlannerSlot;
      const planner = slot.current;
      slot.current = null;
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* starts, []);
      slot.current = planner;
      yield* Layer.build(recoveryWorker);
      yield* TestClock.adjust("9999 millis");
      assert.deepEqual(yield* starts, []);
      decide({ _tag: "stay" });
      yield* TestClock.adjust("1 millis");
      assert.deepEqual(yield* starts, [{ type: "provider-turn.start", runId: first.id }]);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        (yield* projection).runs.map((run) => [run.id, run.status, run.accountWait]),
        [[first.id, "starting", undefined]],
      );
    }).pipe(Effect.provide(runtime(database)));
  }).pipe(
    Effect.provide(SqlitePersistence.layerMemory),
    Effect.provideService(AccountTurnPlannerSlot, { current: null }),
  ),
);

it.effect("a queued delivery can enter a wait and change its reason before becoming ready", () =>
  Effect.gen(function* () {
    const { orchestrator, projection, starts, decide } = yield* setup;
    decide({ _tag: "stay" });
    yield* orchestrator.dispatch(send);
    yield* orchestrator.dispatch({ ...later, dispatchMode: { type: "queue_after_active" } });
    const [active, second] = (yield* projection).runs;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      threadId,
      commandId: CommandId.make("interrupt"),
      runId: active!.id,
    });
    decide({ _tag: "wait", wait });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume"),
      threadId,
    });
    const queued = (yield* projection).runs[1]!;
    assert.strictEqual(queued.status, "queued");
    assert.deepEqual(queued.accountWait, wait);
    assert.isUndefined(queued.queueHeld);
    assert.deepEqual(yield* starts(second!), []);
    const signedOut = { ...wait, reason: "signedOut", until: null, canSpendKept: false } as const;
    yield* Layer.build(recoveryWorker);
    decide({ _tag: "wait", wait: signedOut });
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual((yield* projection).runs[1]!.accountWait, signedOut);
    decide({ _tag: "stay" });
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* starts(second!), [{ type: "provider-turn.start", runId: second!.id }]);
  }).pipe(provide),
);

it.effect("a waiting user message blocks settlement and is cancelled by archive", () =>
  Effect.gen(function* () {
    const { orchestrator, projection, starts, decide } = yield* setup;
    yield* orchestrator.dispatch(send);
    const [first] = (yield* projection).runs;
    const error = yield* Effect.flip(
      orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle"),
        threadId,
      }),
    );
    assert.strictEqual(
      error._tag === "OrchestratorDispatchError" && error.cause,
      `Thread ${threadId} has a queued message. Send it or remove it from the queue before settling.`,
    );
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    decide({ _tag: "stay" });
    yield* orchestrator.resumeQueuedRuns;
    assert.deepEqual(
      (yield* projection).runs.map((run) => [run.status, run.accountWait]),
      [["cancelled", undefined]],
    );
    assert.deepEqual(yield* starts(first!), []);
  }).pipe(provide),
);

it.effect("workspace preparation releases a waiting turn to the queue without starting it", () =>
  Effect.gen(function* () {
    const { orchestrator, projection, outbox, starts } = yield* setup;
    yield* orchestrator.dispatch({ ...send, dispatchMode: { type: "defer_start" } });
    const [first] = (yield* projection).runs;
    const commandId = CommandId.make("release");
    yield* orchestrator.dispatch({
      type: "prepared-run.release",
      threadId,
      commandId,
      runId: first!.id,
    });
    const released = (yield* projection).runs[0]!;
    assert.strictEqual(released.status, "queued");
    assert.deepEqual(released.accountWait, wait);
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
    assert.deepEqual(yield* starts(first!), []);
  }).pipe(provide),
);

it.effect.each([
  { name: "a forced start after a compaction keeps the session", forced: true, compacted: true },
  { name: "a forced start with no compaction starts fresh", forced: true, compacted: false },
  { name: "another fresh start after a compaction starts fresh", forced: false, compacted: true },
])("$name", ({ forced, compacted }) =>
  Effect.gen(function* () {
    const { orchestrator, projection, starts, decide } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    decide({ _tag: "stay" });
    yield* orchestrator.dispatch(send);
    yield* orchestrator.dispatch({
      ...later,
      freshContext: true,
      dispatchMode: { type: "queue_after_active" },
    });
    const before = yield* projection;
    const [active, second] = before.runs;
    const session = before.thread.activeProviderThreadId!;
    if (compacted) {
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          turnItemUpdatedEvent(
            "event:compacted",
            makeTurnItem(threadId, TurnItemId.make("item:compacted"), now, {
              type: "compaction",
              runId: active!.id,
              providerThreadId: session,
              driver: ProviderDriverKind.make("codex"),
            }),
          ),
        ],
      });
    }
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      threadId,
      commandId: CommandId.make("interrupt"),
      runId: active!.id,
    });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume"),
      threadId,
    });
    const after = yield* projection;
    const started = after.runs[1]!;
    const kept = forced && compacted;
    assert.strictEqual(started.status, "starting");
    assert.strictEqual(started.freshContext === true, !kept);
    assert.strictEqual(started.providerThreadId === session, kept);
    assert.deepEqual(
      after.turnItems.flatMap((item) =>
        item.type === "user_message" && item.messageId === later.messageId
          ? [[item.text, item.freshContext === true]]
          : [],
      ),
      [["Later", !kept]],
    );
    assert.deepEqual(yield* starts(second!), [{ type: "provider-turn.start", runId: second!.id }]);
  }).pipe(
    provide,
    Effect.provideService(CoordinatorFreshStart.CoordinatorFreshStart, {
      claim: () => Effect.succeed(false),
      pending: () => Effect.succeed(false),
      text: () => Effect.succeed(""),
      sentMidTurn: () => Effect.succeed(forced),
    }),
  ),
);
