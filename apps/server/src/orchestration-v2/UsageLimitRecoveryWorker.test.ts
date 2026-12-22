import { assert, describe, it } from "@effect/vitest";
import {
  AccountKey,
  CommandId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  AccountTurnPlannerSlot,
  type AccountTurnPlanner,
  type TurnStartDecision,
  type TurnStartInput,
} from "../accounts/switching/AccountTurnPlanner.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

describe("cross-account retry", () => {
  const limitedRunId = RunId.make("run:limited");
  const move = {
    _tag: "move",
    record: { reason: "limited", provider: "codex" },
  } as unknown as TurnStartDecision;
  const pinnedClaudeMove = {
    _tag: "move",
    record: { reason: "pinned", provider: "claudeAgent" },
  } as unknown as TurnStartDecision;

  const sweepOnce = (options: {
    readonly candidate: ProjectionStore.ProjectionLimitRecoveryCandidate;
    readonly decision: TurnStartDecision | null;
    readonly autoResume: boolean;
    readonly automatic?: boolean;
    readonly afterLimitedSwitch?: boolean;
    readonly declined?: boolean;
    readonly failedRunText?: string;
    readonly stopped?: boolean;
    readonly dispatchFails?: boolean;
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const queries: Array<{ readonly crossAccount: boolean | undefined }> = [];
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const armed: Array<unknown> = [];
      const planned: Array<TurnStartInput> = [];
      const planner =
        options.decision === null
          ? null
          : ({
              planTurnStart: (input: TurnStartInput) =>
                Effect.sync(() => {
                  planned.push(input);
                  return options.decision!;
                }),
            } as unknown as AccountTurnPlanner["Service"]);
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: (query) =>
                Effect.sync(() => {
                  queries.push({ crossAccount: query.crossAccount });
                  return dispatched.length > 0 && options.declined !== true
                    ? []
                    : [options.candidate];
                }),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              hasRunInterruptRequest: () => Effect.succeed(options.stopped === true),
              getThread: () => Effect.succeed({ activeProviderThreadId: null } as never),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: options.candidate.id,
                    projectId: ProjectId.make("project:limited"),
                    modelSelection: { instanceId: "codex", model: "gpt-5.1-codex" },
                  },
                  runs: [],
                  messages:
                    options.failedRunText === undefined
                      ? []
                      : [
                          {
                            id: "message:failed-run",
                            threadId: options.candidate.id,
                            runId: limitedRunId,
                            role: "user",
                            text: options.failedRunText,
                            attachments: [],
                          },
                        ],
                  providerThreads: [],
                  providerTurns: [],
                  turnItems: options.afterLimitedSwitch
                    ? [
                        {
                          type: "account_switch",
                          runId: limitedRunId,
                          switch: {
                            runId: limitedRunId,
                            reason: "limited",
                            fromAccountKey: AccountKey.make("account:main"),
                          },
                        },
                      ]
                    : [],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => void dispatched.push(command)).pipe(
                  Effect.andThen(
                    options.dispatchFails === true ? Effect.fail("rejected" as const) : Effect.void,
                  ),
                ) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (command) => Effect.sync(() => void armed.push(command)),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: options.autoResume,
                snoozeLimitedThreads: false,
                accountSwitching: { automatic: options.automatic ?? true },
                providerInstances: {},
                projectSettingsOverrides: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      // Three ticks: a sweep that acted re-checks on the next one, and must not resend.
      yield* TestClock.adjust("15 seconds").pipe(
        Effect.provide(layer),
        Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
      );
      return { queries, dispatched, armed, planned };
    });

  const unarmed = (resetAgoMs: number | null, failedAgoMs = HOUR_MS) => ({
    ...failedThread(failedAgoMs, resetAgoMs ?? 0),
    usageLimitResetAt:
      resetAgoMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
  });

  it.effect.each([
    { name: "no reset time and auto-resume off", resetAgoMs: null, autoResume: false },
    {
      name: "a reset that already passed and auto-resume on",
      resetAgoMs: HOUR_MS / 2,
      autoResume: true,
    },
  ])("continues once on another account now with $name", ({ resetAgoMs, autoResume }) =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(resetAgoMs),
        decision: move,
        autoResume,
      });
      assert.isTrue(result.queries.every((query) => query.crossAccount === true));
      assert.deepEqual(result.armed, []);
      assert.lengthOf(result.dispatched, 1);
      const command = result.dispatched[0]!;
      assert.strictEqual(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.strictEqual(command.usageLimitContinuationOfRunId, limitedRunId);
      assert.strictEqual(command.text, "Continue where you left off.");
      assert.deepEqual(command.dispatchMode, { type: "start_immediately" });
      assert.strictEqual(
        command.commandId,
        CommandId.make("limit-cross-account:thread:limited:run:limited"),
      );
      assert.strictEqual(command.messageId, "limit-cross-account:thread:limited:run:limited");
      assert.lengthOf(result.planned, 1);
      assert.strictEqual(result.planned[0]!.run.usageLimitContinuationOfRunId, limitedRunId);
    }),
  );

  it.effect.each([
    { name: "no reset time", resetAgoMs: null },
    { name: "a reset that passed since", resetAgoMs: 24 * HOUR_MS },
  ])(
    "does not move a failure that finished 25 hours ago, with $name and auto-resume on",
    ({ resetAgoMs }) =>
      Effect.gen(function* () {
        const result = yield* sweepOnce({
          candidate: unarmed(resetAgoMs, 25 * HOUR_MS),
          decision: move,
          autoResume: true,
        });
        assert.deepEqual(result.dispatched, []);
        assert.deepEqual(result.planned, []);
      }),
  );

  it.effect.each(["/compact", "  /Compact "])(
    "does not continue a failed compaction run (%j) on another account",
    (failedRunText) =>
      Effect.gen(function* () {
        const result = yield* sweepOnce({
          candidate: unarmed(null),
          decision: move,
          autoResume: false,
          failedRunText,
        });
        assert.deepEqual(result.dispatched, []);
        assert.deepEqual(result.planned, []);
      }),
  );

  it.effect("still continues a failed turn the owner asked for", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(null),
        decision: move,
        autoResume: false,
        failedRunText: "Fix the flaky test",
      });
      assert.lengthOf(result.dispatched, 1);
    }),
  );

  it.effect("does not move a failed run the user stopped, and arms it as today", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        stopped: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.deepEqual(result.planned, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("arms as today and does not resend when the continuation is rejected", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        declined: true,
        dispatchFails: true,
      });
      assert.lengthOf(result.dispatched, 1);
      assert.lengthOf(result.planned, 1);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("does not resend when the orchestrator declined the continuation", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(null),
        decision: move,
        autoResume: false,
        declined: true,
      });
      assert.lengthOf(result.dispatched, 1);
      assert.lengthOf(result.planned, 1);
    }),
  );

  it.effect("arms as today when the failed run is the first run after a limited switch", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        afterLimitedSwitch: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("never continues a Claude thread on a pinned account, and arms as today", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: pinnedClaudeMove,
        autoResume: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("arms as today when the planner keeps the thread where it is", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: { _tag: "stay" },
        autoResume: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect.each([
    { name: "there is no planner", decision: null, automatic: true },
    { name: "automatic switching is off", decision: move, automatic: false },
  ])("arms as today when $name", ({ decision, automatic }) =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision,
        automatic,
        autoResume: true,
      });
      assert.isTrue(result.queries.every((query) => query.crossAccount !== true));
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );
});
