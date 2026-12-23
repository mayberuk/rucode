import {
  CommandId,
  type IsoDateTime,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  automaticSettlementCommandId,
  isAutoSettlementCandidate,
  resolveAutoSettlementAt,
  threadActivityAtMs,
} from "../orchestration-v2/ThreadSettlementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import { listLaunchesByLauncher, readLaunch } from "./launchRecord.ts";

const IDLE_MS = 10 * 60_000;
const RECHECK_MS = 60_000;
/** Matches the idle settle of an agent thread, so a launcher wakes when its last driver would settle. */
const LAUNCHER_QUIET_MS = 24 * 60 * 60_000;
const DRIVER_END_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.settled",
  "thread.unsettled",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
]);

const keptOpenByPerson = (
  thread: Pick<
    OrchestrationV2AppThread,
    "settledOverride" | "archivedAt" | "pinnedAt" | "autoSettleDisabledAt"
  >,
) =>
  thread.settledOverride !== null ||
  thread.archivedAt !== null ||
  thread.pinnedAt != null ||
  thread.autoSettleDisabledAt != null;

export class ThreadHygiene extends Context.Service<
  ThreadHygiene,
  {
    readonly check: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/coordinator/ThreadHygiene") {}

const make = Effect.gen(function* () {
  const registry = yield* Registry.CoordinatorRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const random = yield* SecureRandom.SecureRandom;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const coordinator = yield* CoordinatorThread;
  const previous = coordinator.read;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      coordinator.read = registry.coordinatorThreadId;
    }),
    () =>
      Effect.sync(() => {
        coordinator.read = previous;
      }),
  );

  const pending = yield* Queue.unbounded<ThreadId>();
  const timers = yield* FiberMap.make<ThreadId>();
  const restoring = new Set(yield* registry.overseenThreadIds);
  const snoozes = new Map<ThreadId, IsoDateTime>();
  const settled = new Map<ThreadId, number>();

  const syncSnooze = Effect.fn("ThreadHygiene.syncSnooze")(function* (
    threadId: ThreadId,
    until: IsoDateTime | undefined,
  ) {
    const previous = snoozes.get(threadId);
    if (previous === until) return;
    const thread = yield* projections.findThread(threadId);
    if (thread === null || threadId === (yield* registry.coordinatorThreadId)) {
      snoozes.delete(threadId);
      return;
    }
    const actual = thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
    if (until !== undefined) {
      // A different stored snooze at startup may be the person's replacement for this hold.
      if (actual !== Date.parse(until) && (actual === null || !restoring.has(threadId))) {
        yield* threads.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
          threadId,
          snoozedUntil: until,
        });
      }
      snoozes.set(threadId, until);
    } else {
      if (previous !== undefined && actual === Date.parse(previous)) {
        yield* threads.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
          threadId,
          reason: "user",
        });
      }
      snoozes.delete(threadId);
    }
  });

  const settle = Effect.fn("ThreadHygiene.settle")(function* (threadId: ThreadId, now: number) {
    const [candidate] = yield* projections.getSettlementCandidates(threadId);
    // A terminal process can exit without a registry event.
    const retryAt = now + RECHECK_MS;
    if (candidate === undefined) {
      const thread = yield* projections.findThread(threadId);
      return thread &&
        thread.settledOverride === null &&
        thread.archivedAt === null &&
        thread.pinnedAt == null &&
        thread.autoSettleDisabledAt == null
        ? retryAt
        : Infinity;
    }
    // The event cursor may still be catching up with a reopen in the committed projection.
    const links = visibleThreadPullRequests(candidate.pullRequests ?? []);
    if (
      !links.some((link) => link.snapshot?.state === "merged") ||
      links.some((link) => link.snapshot?.state !== "closed" && link.snapshot?.state !== "merged")
    )
      return Infinity;
    if (!isAutoSettlementCandidate(candidate, now)) return retryAt;
    const due = threadActivityAtMs(candidate) + IDLE_MS;
    if (due > now) return due;
    const snapshot = DateTime.toEpochMillis(candidate.updatedAt);
    if (settled.get(threadId) === snapshot) return Infinity;
    if (yield* terminals.hasActiveSubprocess({ threadId })) return retryAt;
    if (threadId === (yield* registry.coordinatorThreadId)) return Infinity;
    const settings = resolveProjectSettings(
      yield* settingsService.getSettings,
      candidate.projectId,
    ).settings;
    const settledAt = resolveAutoSettlementAt({
      thread: candidate,
      pullRequest: null,
      nowMs: now,
      autoSettleAfterDays: settings.sidebarAutoSettleAfterDays,
      autoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
      autoSettleKeepPullRequests: settings.sidebarAutoSettleKeepPullRequests,
    });
    if (settledAt === null) return Infinity;
    yield* threads.dispatch({
      type: "thread.auto-settle",
      threadId,
      commandId: automaticSettlementCommandId(threadId, yield* random.uuidV4()),
      snapshotAt: candidate.updatedAt,
      settledAt,
    });
    settled.set(threadId, snapshot);
    return Infinity;
  });

  const recheck = (threadId: ThreadId, delay: number) =>
    FiberMap.run(
      timers,
      threadId,
      Effect.sleep(Math.max(0, delay)).pipe(
        Effect.andThen(Queue.offer(pending, threadId)),
        Effect.asVoid,
      ),
    ).pipe(Effect.asVoid);

  const reconcile = Effect.fn("ThreadHygiene.reconcile")(function* (threadId: ThreadId) {
    yield* FiberMap.remove(timers, threadId);
    if (threadId === (yield* registry.coordinatorThreadId)) {
      snoozes.delete(threadId);
      restoring.delete(threadId);
      settled.delete(threadId);
      return;
    }
    const facts = yield* registry.hygieneFor(threadId);
    const now = yield* Clock.currentTimeMillis;
    const until = facts?.hold?.until;
    const active = until !== undefined && Date.parse(until) > now ? until : undefined;
    yield* syncSnooze(threadId, active);
    restoring.delete(threadId);
    let next = active === undefined ? Infinity : Date.parse(active);
    if (
      facts?.pullRequests.some((pr) => pr.state === "merged") &&
      facts.pullRequests.every((pr) => pr.state === "merged" || pr.state === "closed")
    ) {
      next = Math.min(next, yield* settle(threadId, now));
    } else {
      settled.delete(threadId);
    }
    if (Number.isFinite(next)) {
      yield* recheck(threadId, next - (yield* Clock.currentTimeMillis));
    }
  });

  const launcherPending = yield* Queue.unbounded<ThreadId>();
  const launcherQueued = new Set<ThreadId>();
  const launcherTimers = yield* FiberMap.make<ThreadId>();
  const driverLaunchers = new Map<ThreadId, ThreadId>();
  // Only the deadline this rule set may be moved or cleared; any other stored snooze is a
  // person's or a coordinator hold's.
  const launcherSnoozes = new Map<ThreadId, IsoDateTime>();
  const launcherSettled = new Map<ThreadId, number>();

  const checkLauncher = (launcherId: ThreadId) =>
    Effect.suspend(() => {
      if (launcherQueued.has(launcherId)) return Effect.void;
      launcherQueued.add(launcherId);
      return Queue.offer(launcherPending, launcherId).pipe(Effect.asVoid);
    });

  const recheckLauncher = (launcherId: ThreadId, delay: number) =>
    FiberMap.run(
      launcherTimers,
      launcherId,
      Effect.sleep(Math.max(0, delay)).pipe(Effect.andThen(checkLauncher(launcherId))),
    ).pipe(Effect.asVoid);

  const storedSnoozeMs = (launcher: OrchestrationV2AppThread) =>
    launcher.snoozedUntil == null ? null : DateTime.toEpochMillis(launcher.snoozedUntil);

  const snoozeLauncher = Effect.fn("ThreadHygiene.snoozeLauncher")(function* (
    launcher: OrchestrationV2AppThread,
    until: IsoDateTime,
    now: number,
  ) {
    const stored = storedSnoozeMs(launcher);
    const mine = launcherSnoozes.get(launcher.id);
    const target = Date.parse(until);
    // An expired snooze no longer says anything about when the person wants the thread back.
    const free =
      stored === null ||
      stored <= now ||
      stored === target ||
      (mine !== undefined && stored === Date.parse(mine));
    if (!free) {
      launcherSnoozes.delete(launcher.id);
      return;
    }
    if (stored !== target) {
      yield* threads.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
        threadId: launcher.id,
        snoozedUntil: until,
      });
    }
    launcherSnoozes.set(launcher.id, until);
  });

  const releaseLauncher = Effect.fn("ThreadHygiene.releaseLauncher")(function* (
    launcher: OrchestrationV2AppThread,
  ) {
    const mine = launcherSnoozes.get(launcher.id);
    if (mine === undefined) return;
    if (storedSnoozeMs(launcher) === Date.parse(mine)) {
      yield* threads.dispatch({
        type: "thread.unsnooze",
        commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
        threadId: launcher.id,
        reason: "user",
      });
    }
    launcherSnoozes.delete(launcher.id);
  });

  // `settle` above needs a merged pull request; a launcher's work is done when its drivers are.
  const settleLauncher = Effect.fn("ThreadHygiene.settleLauncher")(function* (
    launcherId: ThreadId,
    now: number,
  ) {
    const retryAt = now + RECHECK_MS;
    const [candidate] = yield* projections.getSettlementCandidates(launcherId);
    if (candidate === undefined) {
      const thread = yield* projections.findThread(launcherId);
      return thread !== null && thread.deletedAt === null && !keptOpenByPerson(thread)
        ? retryAt
        : Infinity;
    }
    if (keptOpenByPerson(candidate)) return Infinity;
    if (!isAutoSettlementCandidate(candidate, now)) return retryAt;
    // Settling clears the stored snooze, so a snooze that is still running has to run out first.
    if (candidate.snoozedUntil != null && DateTime.toEpochMillis(candidate.snoozedUntil) > now)
      return retryAt;
    const snapshot = DateTime.toEpochMillis(candidate.updatedAt);
    if (launcherSettled.get(launcherId) === snapshot) return Infinity;
    if (yield* terminals.hasActiveSubprocess({ threadId: launcherId })) return retryAt;
    if (launcherId === (yield* registry.coordinatorThreadId)) return Infinity;
    yield* threads.dispatch({
      type: "thread.auto-settle",
      threadId: launcherId,
      commandId: automaticSettlementCommandId(launcherId, yield* random.uuidV4()),
      snapshotAt: candidate.updatedAt,
    });
    launcherSettled.set(launcherId, snapshot);
    return Infinity;
  });

  const reconcileLauncher = Effect.fn("ThreadHygiene.reconcileLauncher")(function* (
    launcherId: ThreadId,
  ) {
    yield* FiberMap.remove(launcherTimers, launcherId);
    const launcher = yield* projections.findThread(launcherId);
    if (
      launcher === null ||
      launcher.deletedAt !== null ||
      launcherId === (yield* registry.coordinatorThreadId)
    ) {
      launcherSnoozes.delete(launcherId);
      launcherSettled.delete(launcherId);
      return;
    }
    let drivers = 0;
    let open = 0;
    let working = false;
    let newestActivity = Number.NEGATIVE_INFINITY;
    for (const [driverId, driverLauncher] of driverLaunchers) {
      if (driverLauncher !== launcherId) continue;
      drivers += 1;
      const shell = yield* projections.getThreadShell(driverId);
      if (shell === null) continue;
      newestActivity = Math.max(
        newestActivity,
        threadActivityAtMs({ ...shell, latestResumingMessageAt: null }),
      );
      if (shell.archivedAt !== null || shell.settledOverride === "settled") continue;
      open += 1;
      if (shell.latestRunStartedAt != null) working = true;
    }
    if (drivers === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const deadline = newestActivity + LAUNCHER_QUIET_MS;
    if (working && deadline > now) {
      yield* snoozeLauncher(launcher, DateTime.formatIso(DateTime.makeUnsafe(deadline)), now);
      launcherSettled.delete(launcherId);
      return yield* recheckLauncher(launcherId, deadline - now);
    }
    yield* releaseLauncher(launcher);
    if (open > 0) {
      launcherSettled.delete(launcherId);
      return;
    }
    const next = yield* settleLauncher(launcherId, now);
    if (Number.isFinite(next)) {
      yield* recheckLauncher(launcherId, next - (yield* Clock.currentTimeMillis));
    }
  });

  const onDomainEvent = Effect.fn("ThreadHygiene.onDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    const runEvent = event.type === "run.created" || event.type === "run.updated";
    if (!runEvent && !DRIVER_END_EVENTS.has(event.type)) return;
    let launcherId = driverLaunchers.get(event.threadId);
    if (launcherId === undefined) {
      // The launch is recorded after the driver's thread exists, so its first run can come first.
      if (!runEvent) return;
      const launch = yield* readLaunch(store, event.threadId);
      if (launch?.launcherThreadId == null) return;
      launcherId = launch.launcherThreadId;
      driverLaunchers.set(event.threadId, launcherId);
    }
    yield* checkLauncher(launcherId);
  });

  const check = Effect.fn("ThreadHygiene.check")(function* (threadId: ThreadId) {
    yield* Queue.offer(pending, threadId);
  });
  yield* Stream.runForEach(registry.changes, (change) => {
    switch (change.kind) {
      case "record-changed":
      case "hold-ended":
      case "pull-request-state":
      case "person-message":
      case "thread-idle":
        return check(change.threadId);
      default:
        return Effect.void;
    }
  }).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(Stream.fromQueue(pending), (threadId) =>
    reconcile(threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Coordinator thread hygiene failed", { threadId, error }).pipe(
          Effect.andThen(recheck(threadId, RECHECK_MS)),
        ),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(Stream.fromQueue(launcherPending), (launcherId) =>
    Effect.suspend(() => {
      launcherQueued.delete(launcherId);
      return reconcileLauncher(launcherId);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Coordinator launcher tidying failed", { launcherId, error }).pipe(
          Effect.andThen(recheckLauncher(launcherId, RECHECK_MS)),
        ),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
    onDomainEvent(event).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Reading a driver's launch record failed", {
          threadId: event.threadId,
          error,
        }),
      ),
    ),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Coordinator launcher event stream failed", { cause }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  for (const threadId of restoring) yield* check(threadId);
  const launches = yield* listLaunchesByLauncher(store).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Reading launch records failed", { error }).pipe(
        Effect.as(new Map<ThreadId, ReadonlyArray<{ readonly threadId: ThreadId }>>()),
      ),
    ),
  );
  for (const [launcherId, drivers] of launches) {
    for (const { threadId } of drivers) driverLaunchers.set(threadId, launcherId);
    yield* checkLauncher(launcherId);
  }
  return ThreadHygiene.of({ check });
});

export const layer = Layer.effect(ThreadHygiene, make);
