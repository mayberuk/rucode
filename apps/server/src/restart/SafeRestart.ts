import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as BootService from "../cloud/bootService.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";

const refusalMessages = {
  "desktop-app-hosted":
    "The RuCode desktop app runs this server, so the background service cannot restart it.",
  "dev-server": "A development server is not run by the RuCode service, so it cannot be restarted.",
  "unsupported-platform": "Restarting the background service from RuCode does not work on Windows.",
  "not-managed":
    "This server was not started by the RuCode service, so nothing would start it again.",
  "no-launch-hold": "This server cannot refuse new launches, so it cannot restart safely.",
  "fence-open":
    "A restart on this account needs a valid launch fence, but no fence is held. Take the fence with dp fence, then try again.",
  "fence-stale":
    "A restart on this account needs a valid launch fence, but the fence has expired. Renew the fence with dp fence, then try again.",
  "fence-unreadable":
    "A restart on this account needs a valid launch fence, but the fence record cannot be read. Check the fence with dp fence, then try again.",
  "dp-too-old":
    "The installed dp is too old to report running dispatch parts, so it would never be safe to restart. Update the dispatch plugin, then try again.",
  "stored-work":
    "A restart on this account also needs no stored work, which does not clear while launches are refused. Delete the queued messages, or open the fence with dp fence and let them run (send any that are held), and stop the pull request watches. Then close the fence and try again.",
} as const;

class SafeRestartRefused extends Schema.TaggedError<SafeRestartRefused>()("SafeRestartRefused", {
  reason: Schema.Literals([
    "desktop-app-hosted",
    "dev-server",
    "unsupported-platform",
    "not-managed",
    "no-launch-hold",
    "fence-open",
    "fence-stale",
    "fence-unreadable",
    "dp-too-old",
    "stored-work",
  ]),
  stored: Schema.optionalKey(
    Schema.Struct({
      queuedRuns: Schema.Number,
      heldRuns: Schema.Number,
      pullRequestWatches: Schema.Number,
    }),
  ),
}) {
  override get message(): string {
    const counts =
      this.stored === undefined
        ? ""
        : ` Threads with queued runs: ${this.stored.queuedRuns}. Held runs: ${this.stored.heldRuns}. Pull request watches: ${this.stored.pullRequestWatches}.`;
    return `${refusalMessages[this.reason]}${counts}`;
  }
}

type RestartSources = Effect.Success<
  RestartGuard.RestartGuard["Service"]["restartBlockers"]
>["unreadable"];

export interface SafeRestartOutcome {
  readonly kind: "cancelled" | "timed-out" | "failed";
  readonly message: string;
  /** What was still running when the restart was given up. */
  readonly blockers: ReadonlyArray<RestartGuard.RestartBlocker>;
  /** What could not be read at that point. */
  readonly unreadable: RestartSources;
}

export interface SafeRestartStatus {
  readonly state: "idle" | "waiting" | "restarting";
  readonly waitingFor: ReadonlyArray<RestartGuard.RestartBlocker>;
  /** What could not be read, so the wait cannot end until it can be. */
  readonly unreadable: RestartSources;
  /** ISO time at which the wait gives up; null unless waiting. */
  readonly deadline: string | null;
  /** ISO time. A caller that sees it change knows the restart happened. */
  readonly serverStartedAt: string;
  /** How the latest request ended without a restart; null while one is under way. */
  readonly lastOutcome: SafeRestartOutcome | null;
}

/** Restarts the RuCode service once nothing is running that the restart would cut off. */
export class SafeRestart extends Context.Service<
  SafeRestart,
  {
    /** Refuses new launches and returns at once; the wait goes on in the background. */
    readonly request: (input: {
      readonly waitMinutes: number;
    }) => Effect.Effect<SafeRestartStatus, SafeRestartRefused>;
    readonly status: Effect.Effect<SafeRestartStatus>;
    /** What a restart would cut off now, read fresh whether or not one is waited for. */
    readonly cutOff: RestartGuard.RestartGuard["Service"]["restartBlockers"];
    /** Ends a wait. A restart already handed to the service manager goes ahead. */
    readonly cancel: Effect.Effect<SafeRestartStatus>;
  }
>()("t3/restart/SafeRestart") {}

const READ_INTERVAL = "2 seconds";
// One read is not enough: an outbox row claimed before the hold was taken can still start a turn.
const SAFE_READS = 2;
const RESTART_TIMEOUT = "2 minutes";

type Progress = Omit<SafeRestartStatus, "serverStartedAt">;
type Ending = Pick<SafeRestartOutcome, "kind" | "message">;

const idle: Progress = {
  state: "idle",
  waitingFor: [],
  deadline: null,
  lastOutcome: null,
  unreadable: [],
};

const giveUp = (progress: Progress, ending: Ending): Progress => ({
  ...idle,
  lastOutcome: { ...ending, blockers: progress.waitingFor, unreadable: progress.unreadable },
});

const failed = (message: string): Ending => ({ kind: "failed", message });

const countByKind = (blockers: ReadonlyArray<RestartGuard.RestartBlocker>) => {
  const counts: Partial<Record<RestartGuard.RestartBlocker["kind"], number>> = {};
  for (const { kind } of blockers) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const bootService = yield* BootService.BootService;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const restartGuard = yield* RestartGuard.RestartGuard;
  const fence = yield* LaunchFence.LaunchFence;
  const platform = yield* HostProcess.Platform;

  const unavailable =
    config.mode === "desktop" && config.desktopBootstrapToken !== undefined
      ? "desktop-app-hosted"
      : config.devUrl !== undefined
        ? "dev-server"
        : platform === "win32"
          ? "unsupported-platform"
          : !launcher.managed
            ? "not-managed"
            : undefined;

  const serverStartedAt = DateTime.formatIso(yield* DateTime.now);
  const progress = yield* Ref.make(idle);
  const lock = yield* Semaphore.make(1);
  const waiter = yield* FiberHandle.make<void>();
  /** Done once the latest wait has read the blockers or ended. Written only under `lock`. */
  let firstReadDone: Effect.Effect<void> = Effect.void;

  const status: SafeRestart["Service"]["status"] = Effect.map(Ref.get(progress), (current) => ({
    ...current,
    serverStartedAt,
  }));

  /** Changes nothing unless waiting, so a cancel and a restart cannot both win. */
  const whileWaiting = (next: (current: Progress) => Progress) =>
    Ref.modify(progress, (current) =>
      current.state === "waiting" ? [true, next(current)] : [false, current],
    );

  const awaitSafePoint = Effect.fn("SafeRestart.awaitSafePoint")(function* (
    firstRead: Deferred.Deferred<void>,
  ) {
    let safeReads = 0;
    while (true) {
      const { blockers, unreadable } = yield* restartGuard.restartBlockers;
      yield* whileWaiting((current) => ({ ...current, waitingFor: blockers, unreadable }));
      yield* Deferred.succeed(firstRead, undefined);
      safeReads = blockers.length === 0 && unreadable.length === 0 ? safeReads + 1 : 0;
      if (safeReads === SAFE_READS) return;
      yield* Effect.sleep(READ_INTERVAL);
    }
  });

  const waitThenRestart = Effect.fn("SafeRestart.waitThenRestart")(function* (input: {
    readonly hold: NonNullable<LaunchFence.LaunchFenceValue["restartHold"]>;
    readonly waitMinutes: number;
    readonly held: Deferred.Deferred<void>;
    readonly firstRead: Deferred.Deferred<void>;
  }) {
    let handedOver = false;
    let failure: unknown;

    const restart = Effect.gen(function* () {
      const safe = yield* awaitSafePoint(input.firstRead).pipe(
        Effect.timeoutOption(Duration.minutes(input.waitMinutes)),
      );
      if (Option.isNone(safe)) {
        const { unreadable } = yield* Ref.get(progress);
        return {
          kind: "timed-out",
          message: `It was not safe to restart within ${input.waitMinutes} minutes. Nothing was stopped, and new launches are allowed again.${unreadable.length > 0 ? ` Some running work could not be read (${unreadable.join(", ")}), so the list may be incomplete.` : ""}`,
        } satisfies Ending;
      }
      // Before the call, so a cancel cannot report success for a restart that is on its way.
      const claimed = yield* whileWaiting(() => ({ ...idle, state: "restarting" }));
      if (!claimed) return yield* Effect.interrupt;
      yield* Effect.logInfo("Nothing is left to wait for. Restarting the RuCode service.");
      if ((yield* bootService.restart) === "skipped") {
        return failed(
          "The RuCode service was not restarted: it is not installed, or it serves another RuCode home.",
        );
      }
      handedOver = true;
      yield* Effect.sleep(RESTART_TIMEOUT);
      return failed(
        "The restart was handed to the service manager, but this server is still running 2 minutes later.",
      );
    }).pipe(
      Effect.catch((error) => {
        failure = error;
        return Effect.succeed(failed(error.message));
      }),
    );

    const settle = Effect.fnUntraced(function* (exit: Exit.Exit<Ending>) {
      // Only shutdown interrupts the last sleep, and launches must stay refused until the process ends.
      if (handedOver && Exit.isFailure(exit)) return;
      yield* input.hold.release;
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
        failure = exit.cause;
        yield* Effect.logError("A restart stopped unexpectedly", { cause: exit.cause });
      }
      const ending = Exit.isSuccess(exit)
        ? exit.value
        : failed("The restart stopped unexpectedly. The server log has the details.");
      // A cancel has already recorded how this wait ended.
      const { lastOutcome } = yield* Ref.updateAndGet(progress, (current) =>
        current.state === "idle" ? current : giveUp(current, ending),
      );
      if (lastOutcome === null) return;
      yield* Effect.logInfo("A restart was given up and new launches are allowed again", {
        kind: lastOutcome.kind,
        blockers: countByKind(lastOutcome.blockers),
        unreadable: lastOutcome.unreadable,
        ...(lastOutcome.kind === "failed" ? { error: failure ?? lastOutcome.message } : {}),
      });
    });

    const deadline = DateTime.add(yield* DateTime.now, { minutes: input.waitMinutes });
    yield* Effect.acquireUseRelease(
      input.hold.acquire.pipe(
        Effect.andThen(
          Effect.logInfo("A restart is waiting and new launches are refused", {
            waitMinutes: input.waitMinutes,
          }),
        ),
        Effect.andThen(
          Ref.set(progress, { ...idle, state: "waiting", deadline: DateTime.formatIso(deadline) }),
        ),
        Effect.andThen(Deferred.succeed(input.held, undefined)),
      ),
      () => restart,
      (_, exit) => settle(exit),
    );
  });

  // Returns the first read unawaited, so a slow read cannot hold `lock` against cancel.
  const start = Effect.fn("SafeRestart.start")(function* (waitMinutes: number) {
    if ((yield* Ref.get(progress)).state !== "idle") return firstReadDone;
    const hold = fence.restartHold;
    if (hold === undefined) return yield* new SafeRestartRefused({ reason: "no-launch-hold" });
    if (fence.enforced) {
      yield* LaunchFence.requireValidClosedFence.pipe(
        Effect.provideService(LaunchFence.LaunchFence, fence),
        Effect.mapError(({ cause }) => new SafeRestartRefused({ reason: `fence-${cause}` })),
      );
      // The enforced profile's own check needs these gone too, and would only say so at the end.
      const { queuedRuns, heldRuns, pullRequestWatches } = yield* restartGuard.protectedWork;
      if (queuedRuns + heldRuns + pullRequestWatches > 0) {
        return yield* new SafeRestartRefused({
          reason: "stored-work",
          stored: { queuedRuns, heldRuns, pullRequestWatches },
        });
      }
    }
    if (yield* restartGuard.dpTooOld) {
      return yield* new SafeRestartRefused({ reason: "dp-too-old" });
    }
    const held = yield* Deferred.make<void>();
    const firstRead = yield* Deferred.make<void>();
    const fiber = yield* FiberHandle.run(
      waiter,
      waitThenRestart({ hold, waitMinutes, held, firstRead }),
    );
    // The fiber can end before it gets as far as either signal.
    const orEnded = (signal: Deferred.Deferred<void>) =>
      Effect.asVoid(Effect.raceFirst(Deferred.await(signal), Fiber.await(fiber)));
    yield* orEnded(held);
    firstReadDone = orEnded(firstRead);
    return firstReadDone;
  }, lock.withPermit);

  const request: SafeRestart["Service"]["request"] = Effect.fn("SafeRestart.request")(function* ({
    waitMinutes,
  }) {
    if (unavailable !== undefined) return yield* new SafeRestartRefused({ reason: unavailable });
    yield* yield* start(waitMinutes);
    return yield* status;
  });

  const cancel: SafeRestart["Service"]["cancel"] = Effect.gen(function* () {
    const cancelled = yield* whileWaiting((current) =>
      giveUp(current, {
        kind: "cancelled",
        message:
          "The restart was cancelled. Nothing was stopped, and new launches are allowed again.",
      }),
    );
    if (cancelled) yield* FiberHandle.clear(waiter);
    return yield* status;
  }).pipe(
    // Stopping halfway would leave launches refused with no wait on record.
    Effect.uninterruptible,
    lock.withPermit,
    Effect.withSpan("SafeRestart.cancel"),
  );

  // A status read takes no hold, unlike the wait.
  const cutOff = fence.read.pipe(
    Effect.flatMap((hold) =>
      restartGuard.restartBlockers.pipe(
        Effect.provideService(RestartGuard.DeferPendingStarts, hold !== null),
      ),
    ),
  );
  return SafeRestart.of({ request, status, cutOff, cancel });
});

export const layer = Layer.effect(SafeRestart, make);
