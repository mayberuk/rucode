import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { CommandId, MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  isCompactionCommandMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import {
  CoordinatorThread,
  compactionBlockedByThreadState,
  IDLE_COMPACTION_RECORD_KEYS,
  idleCompactionRecordFilter,
  latestStartedRun,
} from "../../orchestration-v2/IdleCompaction.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLedgerIngest from "../../usage/ledger/UsageLedgerIngest.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";
import * as AccountTurnPlanner from "./AccountTurnPlanner.ts";

// Nothing waits on a settle, so it can sit out a whole ingest pass; past this the ledger has no answer.
const INGEST_WAIT = Duration.seconds(30);
const MINUTE_MS = 60_000;
const STREAM_RETRY_INTERVAL = Duration.seconds(10);
const UNFINISHED_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;

const hasRoom = (reading: UsageAccountReading | undefined, nowMs: number) =>
  reading !== undefined &&
  (reading.limitedUntil === null || DateTime.toEpochMillis(reading.limitedUntil) <= nowMs) &&
  reading.windows.every(
    (window) =>
      window.usedPercent < 100 ||
      (window.resetsAt !== null && DateTime.toEpochMillis(window.resetsAt) <= nowMs),
  );

/**
 * Prepares a move the next turn start will make: compacts a large context on the old account while
 * its prompt cache is warm, and records the cache the first turn on the new account wrote.
 */
const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const planner = yield* AccountTurnPlanner.AccountTurnPlanner;
  const state = yield* AccountSwitchingState.AccountSwitchingState;
  const settings = yield* ServerSettings.ServerSettingsService;
  const ingest = yield* UsageLedgerIngest.UsageLedgerIngest;
  const ledger = yield* UsageLedgerStore.UsageLedgerStore;
  const coordinator = yield* CoordinatorThread;
  const layerScope = yield* Effect.scope;

  const compactBeforeMove = Effect.fn("AccountSwitchReactor.compactBeforeMove")(
    function* (threadId: ThreadId, completed: OrchestrationV2Run) {
      const thread = yield* projections.getThread(threadId);
      if (thread.snoozedUntil && DateTime.isGreaterThan(thread.snoozedUntil, yield* DateTime.now))
        return;
      const activeProviderThreadIds =
        thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
      const records = yield* projections.getThreadRecords(
        threadId,
        ["runs", "messages", "providerThreads", "providerTurns", "turnItems"],
        {
          runStatuses: UNFINISHED_RUN_STATUSES,
          includeLatestExecutedRun: true,
          messageIds: [completed.userMessageId],
          providerThreadIds: activeProviderThreadIds,
          providerTurnThreadIds: activeProviderThreadIds,
          latestProviderTurnUsageOnly: true,
          turnItemTypes: ["account_switch"],
          turnItemRunIds: [completed.id],
        },
      );
      if (latestExecutedRun(records.runs)?.id !== completed.id) return;
      if (
        records.runs.some((run) =>
          (UNFINISHED_RUN_STATUSES as ReadonlyArray<string>).includes(run.status),
        )
      )
        return;
      const message = records.messages.find((entry) => entry.id === completed.userMessageId);
      if (message === undefined || isCompactionCommandMessage(message)) return;

      const current = yield* settings.getSettings;
      const decision = yield* planner.planTurnStart({
        thread: records,
        run: {
          id: RunId.make(`next-turn:${completed.id}`),
          modelSelection: records.thread.modelSelection,
          message: { text: "" },
        },
        isInstanceDisabled: (instanceId) =>
          !resolveProjectProviderInstanceEnabled(current, records.thread.projectId, instanceId),
      });
      if (decision._tag !== "move" || !decision.canStay) return;
      const { record } = decision;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const stateRecords = yield* projections.getThreadRecords(
        threadId,
        IDLE_COMPACTION_RECORD_KEYS,
        idleCompactionRecordFilter(completed.id, activeProviderThreadIds),
      );
      const latestRun = latestStartedRun(stateRecords.runs);
      if (
        latestRun === null ||
        compactionBlockedByThreadState(stateRecords, latestRun, nowMs, yield* coordinator.read)
      )
        return;
      const snapshot = yield* state.snapshot;
      const fromSignIn = snapshot.registry.signIns.find(
        (signIn) => signIn.instanceId === record.fromInstanceId,
      );
      const lastUsage = records.providerTurns
        .filter((turn) => activeProviderThreadIds.includes(turn.providerThreadId))
        .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
        .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
      const driver = records.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      )?.driver;
      const cacheExpiresMs =
        lastUsage?.promptCacheExpiresAt !== undefined
          ? Date.parse(lastUsage.promptCacheExpiresAt)
          : lastUsage === undefined || driver === "claudeAgent"
            ? Number.NaN
            : Date.parse(lastUsage.updatedAt) + 60 * MINUTE_MS;
      if (
        record.contextTokens === null ||
        record.contextTokens < snapshot.settings.compactOverTokens ||
        fromSignIn?.eligibleForAutomatic !== true ||
        !hasRoom(
          snapshot.readings.find((reading) => reading.accountKey === record.fromAccountKey),
          nowMs,
        ) ||
        !(cacheExpiresMs > nowMs)
      )
        return;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        // One compaction per completed run, even across duplicate events.
        commandId: CommandId.make(`server:switch-compact:${threadId}:${completed.id}`),
        messageId: MessageId.make(`switch-compact:${threadId}:${completed.id}`),
        threadId,
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeAccountSwitch",
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("compaction before an account switch skipped", { threadId, cause }),
        ),
      ),
  );

  const firstTurnCacheWrite = Effect.fnUntraced(function* (
    record: AccountSwitchRecord,
    start: DateTime.Utc,
    end: DateTime.Utc,
  ) {
    // Forked into the layer's scope so a timed-out wait leaves the shared pass running.
    const pass = yield* Effect.forkIn(ingest.ingestNow(), layerScope);
    yield* Fiber.join(pass).pipe(Effect.timeoutOption(INGEST_WAIT));
    const result = yield* ledger.query({
      start,
      end,
      bucket: "hour",
      groupBy: "account",
      filter: { threadIds: [record.threadId], accountKeys: [record.toAccountKey] },
      compareWithPrevious: false,
    });
    return result.totals.requests === 0
      ? null
      : result.totals.tokens.cacheWrite5m + result.totals.tokens.cacheWrite1h;
  });

  const settle = Effect.fn("AccountSwitchReactor.settle")(
    function* (threadId: ThreadId, ended: OrchestrationV2Run) {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ended.status === "failed" ? ["account_switch", "error"] : ["account_switch"],
        turnItemRunIds: [ended.id],
      });
      if (ended.status === "failed")
        yield* AccountTurnPlanner.confirmFailure(state, ledger, ended, turnItems);
      const item = turnItems.find(
        (candidate) =>
          candidate.type === "account_switch" &&
          candidate.switch.runId === ended.id &&
          candidate.switch.settledAt === null,
      );
      if (item?.type !== "account_switch") return;
      const record = item.switch;
      const settledAt = ended.completedAt ?? (yield* DateTime.now);
      const tokens = yield* firstTurnCacheWrite(
        record,
        ended.startedAt ?? record.at,
        settledAt,
      ).pipe(
        Effect.catchTags({
          UsageLedgerUnavailableError: () => Effect.succeed(null),
          UsageLedgerStoreError: (cause) =>
            Effect.logWarning("Could not read the first turn's cache cost", { cause }).pipe(
              Effect.as(null),
            ),
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.account-switch.settle",
        commandId: CommandId.make(`server:account-switch-settle:${record.switchId}`),
        threadId,
        switchId: record.switchId,
        firstTurnCacheWriteTokens: tokens,
        settledAt,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("account switch settle skipped", { threadId, cause }),
        ),
      ),
  );

  // A newer completion replaces a thread's pending compaction check; a settle is never cut short.
  const compactions = yield* FiberMap.make<ThreadId>();
  const settles = yield* FiberMap.make<RunId>();
  yield* orchestrator.streamDomainEvents.pipe(
    Stream.tapError((cause) =>
      Effect.logWarning("Lost the domain event stream for account switches, reopening it", {
        cause,
      }),
    ),
    Stream.retry(Schedule.spaced(STREAM_RETRY_INTERVAL)),
    Stream.runForEach((event) => {
      if (event.type !== "run.updated") return Effect.void;
      const run = event.payload;
      return Effect.all([
        run.status === "completed" || run.status === "failed"
          ? FiberMap.run(settles, run.id, settle(event.threadId, run), { onlyIfMissing: true })
          : Effect.void,
        run.status === "completed"
          ? FiberMap.run(compactions, event.threadId, compactBeforeMove(event.threadId, run))
          : Effect.void,
      ]);
    }),
    Effect.catch((cause) => Effect.logWarning("Stopped preparing account switches", { cause })),
    forkParked,
  );
});

export const layer = Layer.effectDiscard(make);
