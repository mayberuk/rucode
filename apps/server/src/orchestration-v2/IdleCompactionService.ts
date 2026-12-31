import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import { scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
import {
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isClaudeInstance, resolveLaunchInstance } from "../provider/launchSettings.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import {
  chiefCompactionDueMs,
  CoordinatorThread,
  idleCompactionWindow,
  latestStartedRun,
} from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// Newer messages start runs, which push the due time past any older message dropped here.
const RECENT_USER_MESSAGES = 20;

/**
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away when its scheduled task fires again after expiry (Codex's cache never expires). Chief
 * follows `chiefCompactionDueMs` instead, whatever the setting says. Timers live in memory, so a
 * restart skips compactions still waiting, except Chief's.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const coordinator = yield* CoordinatorThread;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const backgroundCompactions = yield* BackgroundCompactions;

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    if (
      task === null ||
      !task.enabled ||
      task.threadId !== threadId ||
      scheduledTaskThreadMode(task) !== "continue" ||
      task.nextRunAt === null
    )
      return null;
    const nextRunMs = Date.parse(task.nextRunAt);
    return Number.isFinite(nextRunMs) ? nextRunMs : null;
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        if (threadId === (yield* coordinator.read)) return;
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const isChief = threadId === current.chiefThreadId;
        const mode = resolveIdleCompaction(
          current,
          resolveLaunchInstance(current, thread).instanceId,
        );
        if (
          !isClaudeInstance(current, thread.providerInstanceId) ||
          (!isChief && mode === "off") ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const nextRunMs = isChief ? null : yield* nextScheduledRunMs(threadId, run.userMessageId);
        if (!isChief && mode !== "beforeCacheExpires" && nextRunMs === null) return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [run.id],
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        const recordsMode = resolveIdleCompaction(
          current,
          resolveLaunchInstance(current, records.thread).instanceId,
        );
        if (
          (!isChief &&
            (recordsMode === "off" ||
              (recordsMode !== "beforeCacheExpires" && nextRunMs === null))) ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = latestStartedRun(records.runs);
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        /** After this a compaction is no longer wanted; Chief's never lapses. */
        let closesAtMs = Number.POSITIVE_INFINITY;
        if (isChief) {
          // The person may have written since the run, without that message starting one.
          const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
            messageRoles: ["user"],
            recentMessageLimit: RECENT_USER_MESSAGES,
          });
          const due = chiefCompactionDueMs(
            { ...records, messages: [...records.messages, ...messages] },
            nowMs,
            yield* coordinator.read,
          );
          if (due?.runId !== run.id) return;
          if (nowMs < due.dueMs) {
            yield* Effect.sleep(Duration.millis(due.dueMs - nowMs));
            continue;
          }
        } else {
          const window = idleCompactionWindow(records, nowMs, yield* coordinator.read);
          if (window?.runId !== run.id) return;
          // The next scheduled run would miss the cache, so compact while it is warm.
          const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
          if (!compactNow && recordsMode !== "beforeCacheExpires") return;
          if (!compactNow && nowMs < window.startMs) {
            yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
            continue;
          }
          closesAtMs = window.endMs;
        }
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          !latestRun?.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        // A copy still being prepared answers this /compact once ready; a second compaction now
        // would discard it. If it is dropped instead, the next pass sends a plain /compact.
        // Past the cache expiry the window closes, so a copy that never settles sends nothing.
        if (records.thread.activeProviderThreadId !== null) {
          const waited = yield* backgroundCompactions
            .settled(records.thread.activeProviderThreadId)
            .pipe(Effect.timeoutOption(Duration.millis(closesAtMs - nowMs)));
          if (Option.isNone(waited) || waited.value) continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${run.id}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${run.id}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    // Chief's timer cannot wait for a completed run: it may have completed before a restart, or
    // before the thread became Chief.
    const armChief = Effect.fn("IdleCompactionService.armChief")(
      function* (chiefThreadId: ThreadId) {
        const { runs } = yield* projections.getThreadRecords(chiefThreadId, ["runs"]);
        const latestRun = latestStartedRun(runs);
        if (latestRun?.status !== "completed") return;
        yield* FiberMap.run(timers, chiefThreadId, compactWhenDue(chiefThreadId, latestRun));
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Chief compaction not scheduled", { threadId, cause }),
          ),
        ),
    );
    // Subscribed before the first read, so a change between the two is not lost.
    const settingsChanges = yield* settings.subscribeChanges;
    yield* forkParked(
      Stream.concat(Stream.fromEffect(settings.getSettings), settingsChanges).pipe(
        Stream.map((current) => current.chiefThreadId),
        Stream.changes,
        Stream.runForEach((chiefThreadId) =>
          chiefThreadId === null ? Effect.void : armChief(chiefThreadId),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
