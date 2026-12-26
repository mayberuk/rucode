import {
  CommandId,
  IsoDateTime,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as GitManager from "../git/GitManager.ts";
import {
  idleSettlementCommandId,
  mayHaveOpenPullRequest,
} from "../orchestration-v2/idleSettlement.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { SettlementHolds } from "../orchestration-v2/SettlementHolds.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  isAutoSettlementCandidate,
  threadActivityAtMs,
} from "../orchestration-v2/ThreadSettlementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import { listLaunches, type LaunchRecord } from "./launchRecord.ts";

const RECHECK_MS = 60_000;
const SETTLE_QUIET_MS = 10 * 60_000;
/** Matches the idle settle of an agent thread, so a launcher wakes when its last driver would settle. */
const DRIVER_QUIET_MS = 24 * 60 * 60_000;
/**
 * Each move writes an event and pushes the thread to every client, and one driver turn has three.
 * An expected time skips this: it changes only when a driver is launched or ends.
 */
const DEADLINE_MOVE_MS = 15 * 60_000;

const DRIVER_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "thread.settled",
  "thread.unsettled",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
]);
/** What can end a reason to leave a launcher as it is. */
const LAUNCHER_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "thread.unsettled",
  "thread.unarchived",
  "thread.unpinned",
  "thread.auto-settle-set",
]);

const TIDYING_FACT_KEY = "launcher-tidying";
const TidyingState = Schema.Struct({
  /** Snoozes this rule set. The previous one stays until the next move, in case a stop came between. */
  deadlines: Schema.Array(IsoDateTime),
  /** When this rule last woke the launcher; a later wake is a person's. */
  releasedAt: Schema.NullOr(IsoDateTime),
  /** Stored before this rule wakes the launcher, so a stop in between leaves that wake its own. */
  releasing: Schema.optionalKey(Schema.Boolean),
  /** When the last open driver ended; null while one is open. */
  driversEndedAt: Schema.NullOr(IsoDateTime),
});
type TidyingState = typeof TidyingState.Type;
const decodeTidyingState = Schema.decodeUnknownOption(TidyingState);
const initialState: TidyingState = { deadlines: [], releasedAt: null, driversEndedAt: null };

const isoOf = (ms: number): IsoDateTime => DateTime.formatIso(DateTime.makeUnsafe(ms));
const msOf = (value: DateTime.Utc | null | undefined) =>
  value == null ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(value);
const parsedMs = (value: IsoDateTime | null) =>
  value === null ? Number.NEGATIVE_INFINITY : Date.parse(value);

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

/** A new snooze hides an unanswered question or a failure, and stops a cut-off run from resuming. */
const snoozeWouldHide = (shell: OrchestrationV2ThreadShell) =>
  shell.pinnedAt != null ||
  shell.archivedAt !== null ||
  shell.settledOverride === "settled" ||
  shell.activeRunId !== null ||
  shell.activityRunStatus != null ||
  shell.status === "failed" ||
  shell.status === "queued" ||
  // A server restart leaves the run it cut off cancelled until it continues the thread.
  shell.status === "cancelled" ||
  shell.status === "interrupted" ||
  // A restart drops awaited work, and the snooze would then refuse the continuation. Watches survive.
  backgroundWorkHoldsCompletion(
    (shell.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
  ) ||
  shell.pendingRuntimeRequest !== null ||
  (shell.pendingGuestMessageCount ?? 0) > 0 ||
  (shell.openQuestions?.length ?? 0) > 0 ||
  shell.possibleQuestionAt != null;

interface Launch {
  readonly launcherId: ThreadId;
  readonly recordedAt: IsoDateTime;
  readonly doneBy: IsoDateTime | null;
}

/** Snoozes the thread that launched an initiative's drivers while they work, and settles it after. */
export class LauncherTidying extends Context.Service<
  LauncherTidying,
  {
    /** Call once the launch record is stored. */
    readonly launched: (driverId: ThreadId, record: LaunchRecord) => Effect.Effect<void>;
  }
>()("t3/coordinator/LauncherTidying") {}

const make = Effect.gen(function* () {
  const registry = yield* Registry.CoordinatorRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitManager.GitManager;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const terminals = yield* TerminalManager.TerminalManager;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const holds = yield* SettlementHolds;

  const pending = yield* Queue.unbounded<ThreadId>();
  const queued = new Set<ThreadId>();
  const timers = yield* FiberMap.make<ThreadId>();
  const launches = new Map<ThreadId, Launch>();
  const launcherIds = new Set<ThreadId>();
  const states = new Map<ThreadId, TidyingState>();
  // A launcher keeps every driver it ever had, so ended ones are read once.
  const endedDrivers = new Map<
    ThreadId,
    { readonly activityAt: number; readonly endedAt: number }
  >();
  // A queued follow-up is presented as the latest run and has no start time, so starts are kept.
  const startedDrivers = new Set<ThreadId>();
  // Applied when a launcher is next checked: dropping the entry as the event arrives would let a
  // check already under way put its older reading back.
  const changedDrivers = new Set<ThreadId>();

  const check = (launcherId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(launcherId)) return Effect.void;
      queued.add(launcherId);
      return Queue.offer(pending, launcherId).pipe(Effect.asVoid);
    });

  const recheck = (launcherId: ThreadId, delay: number) =>
    FiberMap.run(
      timers,
      launcherId,
      Effect.sleep(Math.max(0, delay)).pipe(Effect.andThen(check(launcherId))),
    ).pipe(Effect.asVoid);

  const stateOf = Effect.fn("LauncherTidying.stateOf")(function* (launcherId: ThreadId) {
    const known = states.get(launcherId);
    if (known !== undefined) return known;
    const facts = yield* store.getFacts(launcherId);
    const state = Option.getOrElse(
      decodeTidyingState(facts.find((fact) => fact.factKey === TIDYING_FACT_KEY)?.value),
      () => initialState,
    );
    states.set(launcherId, state);
    return state;
  });

  const save = Effect.fn("LauncherTidying.save")(function* (
    launcherId: ThreadId,
    state: TidyingState,
  ) {
    yield* store.putFact({
      threadId: launcherId,
      factKey: TIDYING_FACT_KEY,
      value: state,
      source: "rucode-events",
      observedAt: isoOf(yield* Clock.currentTimeMillis),
      budgetSeconds: null,
    });
    states.set(launcherId, state);
    return state;
  });

  const commandId = Effect.map(random.uuidV4(), (uuid) => CommandId.make(`coordinator:${uuid}`));

  const snooze = Effect.fn("LauncherTidying.snooze")(function* (
    launcher: OrchestrationV2AppThread,
    state: TidyingState,
    drivers: {
      readonly deadline: number;
      readonly deadlineIsExpected: boolean;
      readonly newestLaunchAt: number;
    },
    now: number,
  ) {
    const { deadline, deadlineIsExpected, newestLaunchAt } = drivers;
    const stored = launcher.snoozedUntil == null ? null : msOf(launcher.snoozedUntil);
    if (stored !== null && stored > now) {
      // An expected time is often a round hour, which a person may well have picked too, so there
      // an equal time alone does not make the snooze this rule's.
      const own =
        (!deadlineIsExpected && stored === deadline) ||
        state.deadlines.some((mine) => Date.parse(mine) === stored);
      if (!own) return;
      if (
        deadlineIsExpected ? stored === deadline : Math.abs(deadline - stored) < DEADLINE_MOVE_MS
      ) {
        if (!state.deadlines.some((mine) => Date.parse(mine) === stored)) {
          yield* save(launcher.id, { ...state, deadlines: [isoOf(stored)] });
        }
        return;
      }
    }
    const shell = yield* projections.getThreadShell(launcher.id);
    if (shell === null || snoozeWouldHide(shell)) return;
    const wokenAt = msOf(launcher.lastSnoozeWakeAt);
    const personAt = Math.max(
      msOf(shell.latestUserAuthoredMessageAt),
      msOf(shell.unsettledAt),
      wokenAt > parsedMs(state.releasedAt) ? wokenAt : Number.NEGATIVE_INFINITY,
    );
    // Someone who came back to the launcher after its newest launch keeps it until the next one.
    if (personAt > newestLaunchAt) return;
    const until = isoOf(deadline);
    // Stored first: a stop between the two must not leave a snooze that looks like a person's.
    yield* save(launcher.id, {
      ...state,
      deadlines: stored === null ? [until] : [isoOf(stored), until],
    });
    yield* threads.dispatch({
      type: "thread.snooze",
      commandId: yield* commandId,
      threadId: launcher.id,
      snoozedUntil: until,
      snapshotAt: launcher.updatedAt,
    });
  });

  const release = Effect.fn("LauncherTidying.release")(function* (
    launcher: OrchestrationV2AppThread,
    state: TidyingState,
  ) {
    const stored = msOf(launcher.snoozedUntil);
    if (!state.deadlines.some((mine) => Date.parse(mine) === stored)) return;
    yield* save(launcher.id, { ...state, releasing: true });
    yield* (
      threads
        .dispatch({
          type: "thread.unsnooze",
          commandId: yield* commandId,
          threadId: launcher.id,
          reason: "user",
          snapshotAt: launcher.updatedAt,
        })
        // Refused, so a wake that follows is not this rule's.
        .pipe(Effect.tapError(() => save(launcher.id, state)))
    );
    yield* save(launcher.id, {
      ...state,
      deadlines: [],
      releasedAt: isoOf(yield* Clock.currentTimeMillis),
    });
  });

  /** Finishes a release that woke the launcher but stopped before saying so. */
  const finishRelease = (launcher: OrchestrationV2AppThread, state: TidyingState) => {
    const { releasing, ...rest } = state;
    if (releasing !== true) return Effect.succeed(state);
    return save(
      launcher.id,
      launcher.snoozedUntil == null && launcher.lastSnoozeWakeAt != null
        ? { ...rest, deadlines: [], releasedAt: DateTime.formatIso(launcher.lastSnoozeWakeAt) }
        : rest,
    );
  };

  /** Looks up a pull request no link records yet. One that cannot be read counts as open. */
  const branchMayHaveOpenPullRequest = Effect.fn("LauncherTidying.branchMayHaveOpenPullRequest")(
    function* (thread: ProjectionStore.ProjectionSettlementCandidate) {
      const { branch, worktreePath } = thread;
      // Looked up even with links: a reused branch can have a newer pull request none records.
      if (branch === null) return false;
      const project = yield* projects.getShell(thread.projectId);
      if (Option.isNone(project)) return false;
      // A worktree folder can outlive its .git, and git fails there.
      const inWorktree =
        worktreePath !== null && (yield* fileSystem.exists(path.join(worktreePath, ".git")));
      const pullRequest = yield* git.branchPullRequest(
        { cwd: inWorktree ? worktreePath : project.value.workspaceRoot, branch },
        { refresh: true },
      );
      return pullRequest?.state === "open";
    },
    Effect.orElseSucceed(() => true),
  );

  /** When to look again, or Infinity to wait for an event. */
  const settle = Effect.fn("LauncherTidying.settle")(function* (
    launcherId: ThreadId,
    driversEndedAt: number,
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
    // Asked to do something else since; only a new set of drivers makes it a finished launcher again.
    if (msOf(candidate.latestResumingMessageAt) > driversEndedAt) return Infinity;
    // Its own last run did not finish, so what it was doing still needs the person.
    if (
      candidate.status === "failed" ||
      candidate.status === "cancelled" ||
      candidate.status === "interrupted"
    )
      return Infinity;
    if (!isAutoSettlementCandidate(candidate, now)) return retryAt;
    if ((yield* holds.read).withOpenQuestion.has(launcherId)) return retryAt;
    if (mayHaveOpenPullRequest(candidate)) {
      const linkedOpen = mayHaveOpenPullRequest({
        pullRequests: candidate.pullRequests ?? [],
        linkedPullRequest: null,
        branchPullRequest: null,
      });
      // A reference no link covers has no state to watch change.
      return linkedOpen ? retryAt : now + DEADLINE_MOVE_MS;
    }
    // Settling clears the stored snooze, so a snooze that is still running has to run out first.
    if (msOf(candidate.snoozedUntil) > now) return retryAt;
    const quietAt = threadActivityAtMs(candidate) + SETTLE_QUIET_MS;
    if (quietAt > now) return quietAt;
    if (yield* terminals.hasActiveSubprocess({ threadId: launcherId })) return retryAt;
    if (yield* branchMayHaveOpenPullRequest(candidate)) return now + DEADLINE_MOVE_MS;
    if (launcherId === (yield* registry.coordinatorThreadId)) return Infinity;
    // A question can arrive during the reads above.
    if ((yield* holds.read).withOpenQuestion.has(launcherId)) return retryAt;
    // The idle id leaves terminals and the settle script alone: finished drivers say nothing about
    // whether the launcher's own workspace is still needed.
    yield* threads.dispatch({
      type: "thread.auto-settle",
      threadId: launcherId,
      commandId: idleSettlementCommandId(launcherId, yield* random.uuidV4()),
      snapshotAt: candidate.updatedAt,
    });
    return Infinity;
  });

  const readDrivers = Effect.fn("LauncherTidying.readDrivers")(function* (launcherId: ThreadId) {
    let open = 0;
    let anyStarted = false;
    let newestActivityAt = Number.NEGATIVE_INFINITY;
    let latestExpectedAt = Number.NEGATIVE_INFINITY;
    let latestQuietAt = Number.NEGATIVE_INFINITY;
    let newestLaunchAt = Number.NEGATIVE_INFINITY;
    let newestEndAt = Number.NEGATIVE_INFINITY;
    for (const [driverId, launch] of launches) {
      if (launch.launcherId !== launcherId) continue;
      newestLaunchAt = Math.max(newestLaunchAt, Date.parse(launch.recordedAt));
      if (changedDrivers.delete(driverId)) endedDrivers.delete(driverId);
      const ended = endedDrivers.get(driverId);
      if (ended !== undefined) {
        newestActivityAt = Math.max(newestActivityAt, ended.activityAt);
        newestEndAt = Math.max(newestEndAt, ended.endedAt);
        continue;
      }
      const shell = yield* projections.getThreadShell(driverId);
      const activityAt =
        shell === null
          ? Number.NEGATIVE_INFINITY
          : threadActivityAtMs({ ...shell, latestResumingMessageAt: null });
      newestActivityAt = Math.max(newestActivityAt, activityAt);
      if (shell === null || shell.archivedAt !== null || shell.settledOverride === "settled") {
        const endedAt = Math.max(msOf(shell?.settledAt), msOf(shell?.archivedAt));
        newestEndAt = Math.max(newestEndAt, endedAt);
        endedDrivers.set(driverId, { activityAt, endedAt });
        continue;
      }
      open += 1;
      const expectedAt = parsedMs(launch.doneBy);
      // A time that has passed still counts: the quiet rule would put the launcher back to sleep.
      if (expectedAt > Date.parse(launch.recordedAt)) {
        latestExpectedAt = Math.max(latestExpectedAt, expectedAt);
      } else {
        latestQuietAt = Math.max(latestQuietAt, activityAt + DRIVER_QUIET_MS);
      }
      // A run still preparing or starting can fail without ever having run.
      if (
        shell.latestRunStartedAt != null ||
        shell.activityRunStatus === "running" ||
        shell.activityRunStatus === "waiting"
      ) {
        startedDrivers.add(driverId);
      }
      if (startedDrivers.has(driverId)) anyStarted = true;
    }
    const anyExpected = Number.isFinite(latestExpectedAt);
    return {
      open,
      anyStarted,
      deadline: anyExpected
        ? Math.max(latestExpectedAt, latestQuietAt)
        : newestActivityAt + DRIVER_QUIET_MS,
      deadlineIsExpected: anyExpected && latestExpectedAt >= latestQuietAt,
      newestLaunchAt,
      newestEndAt,
    };
  });

  const reconcile = Effect.fn("LauncherTidying.reconcile")(function* (launcherId: ThreadId) {
    yield* FiberMap.remove(timers, launcherId);
    const launcher = yield* projections.findThread(launcherId);
    if (
      launcher === null ||
      launcher.deletedAt !== null ||
      launcher.archivedAt !== null ||
      launcherId === (yield* registry.coordinatorThreadId)
    )
      return;
    const drivers = yield* readDrivers(launcherId);
    const now = yield* Clock.currentTimeMillis;
    let state = yield* finishRelease(launcher, yield* stateOf(launcherId));
    if (drivers.open > 0 && state.driversEndedAt !== null) {
      state = yield* save(launcherId, { ...state, driversEndedAt: null });
    } else if (drivers.open === 0 && state.driversEndedAt === null) {
      // Not the time of this pass: a message sent after the drivers ended must still count. With no
      // readable driver the last launch is the latest time known to precede their end.
      const endedAt =
        [drivers.newestEndAt, drivers.newestLaunchAt].find((at) => Number.isFinite(at)) ?? now;
      state = yield* save(launcherId, { ...state, driversEndedAt: isoOf(endedAt) });
    }
    if (drivers.anyStarted && drivers.deadline > now) {
      yield* snooze(launcher, state, drivers, now);
      return yield* recheck(launcherId, drivers.deadline - now);
    }
    yield* release(launcher, state);
    if (drivers.open > 0) return;
    const next = yield* settle(launcherId, parsedMs(state.driversEndedAt), now);
    if (Number.isFinite(next)) {
      yield* recheck(launcherId, next - (yield* Clock.currentTimeMillis));
    }
  });

  const remember = (driverId: ThreadId, record: LaunchRecord) => {
    if (record.launcherThreadId === null) {
      launches.delete(driverId);
      return;
    }
    launches.set(driverId, {
      launcherId: record.launcherThreadId,
      recordedAt: record.recordedAt,
      doneBy: record.doneBy ?? null,
    });
    launcherIds.add(record.launcherThreadId);
  };

  const onDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const launch = launches.get(event.threadId);
    if (launch !== undefined && DRIVER_EVENTS.has(event.type)) {
      changedDrivers.add(event.threadId);
      yield* check(launch.launcherId);
    }
    if (launcherIds.has(event.threadId) && LAUNCHER_EVENTS.has(event.type)) {
      yield* check(event.threadId);
    }
  });

  yield* Stream.runForEach(Stream.fromQueue(pending), (launcherId) =>
    Effect.suspend(() => {
      queued.delete(launcherId);
      return reconcile(launcherId);
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Tidying a launcher thread failed; trying again in a minute", {
            launcherId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.andThen(recheck(launcherId, RECHECK_MS))),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));

  const recheckAll = Effect.suspend(() => {
    endedDrivers.clear();
    return Effect.forEach([...launcherIds], check, { discard: true });
  });
  yield* Stream.runForEach(threads.streamDomainEvents, onDomainEvent).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning(
          "Launcher tidying lost the thread event stream; following it again in a minute",
          { cause: Cause.pretty(cause) },
        ),
    ),
    Effect.andThen(Effect.sleep(RECHECK_MS)),
    Effect.andThen(recheckAll),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );

  const loadLaunches = listLaunches(store).pipe(
    Effect.flatMap((recorded) => {
      for (const { threadId, record } of recorded) {
        // A launch reported while this read was failing is newer.
        if (!launches.has(threadId)) remember(threadId, record);
      }
      return recheckAll;
    }),
    Effect.tapError((error) =>
      Effect.logWarning("Reading launch records failed; trying again in a minute", { error }),
    ),
  );
  yield* loadLaunches.pipe(
    Effect.catch(() =>
      Effect.sleep(RECHECK_MS).pipe(
        Effect.andThen(loadLaunches),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- launches from before a restart are unknown until read; ends when the read succeeds or the service scope closes
        Effect.retry(Schedule.forever),
        Effect.forkScoped,
      ),
    ),
  );

  return LauncherTidying.of({
    launched: Effect.fn("LauncherTidying.launched")(function* (driverId, record) {
      const previous = launches.get(driverId)?.launcherId;
      remember(driverId, record);
      if (record.launcherThreadId !== null) yield* check(record.launcherThreadId);
      if (previous !== undefined && previous !== record.launcherThreadId) yield* check(previous);
    }),
  });
});

export const layer = Layer.effect(LauncherTidying, make);
