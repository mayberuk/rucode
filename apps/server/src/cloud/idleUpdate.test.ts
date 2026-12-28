import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateResult,
  type ServerUpdateWait,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as RestartGuard from "../restart/RestartGuard.ts";
import * as IdleUpdate from "./idleUpdate.ts";

const thread = (
  id: string,
  title: string,
  kind: RestartGuard.RestartBlocker["kind"] = "turn",
): RestartGuard.RestartBlocker => ({ kind, threadId: ThreadId.make(id), title });
const busy = thread("thread:busy", "Busy thread");
const accepted: ServerSelfUpdateResult = {
  targetVersion: "1.1.0",
  method: "boot-service",
  updateId: "launcher-id",
};
const waitingFor = (...work: ServerUpdateWait["waitingFor"]): ServerUpdateWait => ({
  state: "waiting",
  fromVersion: "1.0.0",
  targetVersion: "1.1.0",
  waitingFor: work,
  unreadable: false,
});
const busyWork = { threadId: ThreadId.make("thread:busy"), title: "Busy thread" };

const makeHarness = Effect.fn("test.make_idle_update_harness")(function* (
  update: Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError> = Effect.succeed(accepted),
) {
  const fs = yield* FileSystem.FileSystem;
  const fence = yield* LaunchFence.make({
    dir: yield* fs.makeTempDirectoryScoped({ prefix: "idle-update-fence-" }),
    account: "scratch",
    enforced: false,
  });
  const work = {
    blockers: [] as ReadonlyArray<RestartGuard.RestartBlocker>,
    /** A person's prompt that is about to start, which only a launch hold defers. */
    pendingStart: undefined as RestartGuard.RestartBlocker | undefined,
    reads: 0,
  };
  const staged: string[] = [];
  const updates: ServerSelfUpdateInput[] = [];
  const idleUpdate = yield* IdleUpdate.make({
    fromVersion: "1.0.0",
    restartBlockers: Effect.gen(function* () {
      work.reads += 1;
      const deferred = work.pendingStart === undefined || (yield* RestartGuard.DeferPendingStarts);
      return {
        blockers: deferred ? work.blockers : [...work.blockers, work.pendingStart!],
        unreadable: [],
      };
    }),
    update: (input) =>
      Effect.suspend(() => {
        if (input.stageOnly === true) {
          staged.push(input.targetVersion);
          return Effect.succeed(accepted);
        }
        updates.push(input);
        return update;
      }),
    commitDesktopUpdate: () => Effect.die("unexpected desktop commit"),
  }).pipe(Effect.provideService(LaunchFence.LaunchFence, fence));
  return {
    ...idleUpdate,
    work,
    staged,
    updates,
    state: idleUpdate.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
    launchesHeld: Effect.map(fence.read, (hold) => hold !== null),
  };
});

it.layer(NodeServices.layer)("update when idle", (it) => {
  it.effect("waits for running work without holding launches, then updates once it ends", () =>
    Effect.gen(function* () {
      const idle = yield* makeHarness();
      const sent: Array<ServerUpdateWait | null> = [];
      yield* idle.changes.pipe(
        Stream.runForEach((wait) => Effect.sync(() => void sent.push(wait))),
        Effect.forkScoped({ startImmediately: true }),
      );
      idle.work.blockers = [
        busy,
        thread("thread:asks", "Asks", "question"),
        thread("thread:asks", "Asks", "background_shell"),
      ];
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("1 second");
      const waiting = waitingFor(busyWork, {
        threadId: ThreadId.make("thread:asks"),
        title: "Asks",
        needsAnswer: true,
      });
      expect(yield* idle.state).toEqual(waiting);
      expect(idle.staged).toEqual(["1.1.0"]);

      const sentBefore = sent.length;
      const readsBefore = idle.work.reads;
      yield* TestClock.adjust("1 hour");
      expect(yield* idle.state).toEqual(waiting);
      expect(sent.length).toBe(sentBefore);
      expect(idle.work.reads - readsBefore).toBe(240);
      expect(yield* idle.launchesHeld).toBe(false);
      expect(idle.updates).toEqual([]);

      idle.work.blockers = [];
      yield* TestClock.adjust("20 seconds");
      expect(idle.updates).toEqual([{ targetVersion: "1.1.0", force: true }]);
      expect(yield* idle.state).toMatchObject({ state: "updating", targetVersion: "1.1.0" });
      expect(yield* idle.launchesHeld).toBe(true);
    }),
  );

  it.effect("goes back to waiting when work starts during the last check", () =>
    Effect.gen(function* () {
      const idle = yield* makeHarness();
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("2 seconds");
      expect(yield* idle.launchesHeld).toBe(true);

      idle.work.blockers = [busy];
      yield* TestClock.adjust("2 seconds");
      expect(yield* idle.state).toEqual(waitingFor(busyWork));
      expect(yield* idle.launchesHeld).toBe(false);
      expect(idle.updates).toEqual([]);

      idle.work.blockers = [];
      yield* TestClock.adjust("20 seconds");
      expect(idle.updates.length).toBe(1);
    }),
  );

  it.effect("counts a prompt that is about to start as work, since nothing defers it", () =>
    Effect.gen(function* () {
      const idle = yield* makeHarness();
      idle.work.pendingStart = busy;
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("1 minute");
      expect(yield* idle.state).toEqual(waitingFor(busyWork));
      expect(idle.updates).toEqual([]);
    }),
  );

  it.effect.each([
    { when: "while work runs", blockers: [busy], held: false },
    { when: "during the last check", blockers: [], held: true },
  ])("cancels $when and never updates", ({ blockers, held }) =>
    Effect.gen(function* () {
      const idle = yield* makeHarness();
      idle.work.blockers = blockers;
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("2 seconds");
      expect(yield* idle.launchesHeld).toBe(held);

      yield* idle.cancel;
      expect(yield* idle.state).toBeNull();
      expect(yield* idle.launchesHeld).toBe(false);
      idle.work.blockers = [];
      yield* TestClock.adjust("1 minute");
      expect(idle.updates).toEqual([]);
      expect(yield* idle.state).toBeNull();
    }),
  );

  it.effect("replaces a waiting update with a newer version", () =>
    Effect.gen(function* () {
      const idle = yield* makeHarness();
      idle.work.blockers = [busy];
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("2 seconds");
      yield* idle.request({ targetVersion: "1.2.0" });
      yield* TestClock.adjust("2 seconds");
      expect(yield* idle.state).toEqual({ ...waitingFor(busyWork), targetVersion: "1.2.0" });

      idle.work.blockers = [];
      yield* TestClock.adjust("20 seconds");
      expect(idle.updates.map((input) => input.targetVersion)).toEqual(["1.2.0"]);
    }),
  );

  it.effect.each([
    {
      name: "the launcher refuses",
      update: Effect.fail(new ServerSelfUpdateError({ reason: "The backup does not fit." })),
      after: "4 seconds",
      reason: "The backup does not fit.",
    },
    {
      name: "the server is never stopped",
      update: Effect.succeed(accepted),
      after: "11 minutes",
      reason: "The update was accepted, but this server is still running 10 minutes later.",
    },
  ] as const)("shows why it failed and allows launches when $name", ({ update, after, reason }) =>
    Effect.gen(function* () {
      const idle = yield* makeHarness(update);
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust(after);
      expect(yield* idle.state).toMatchObject({ state: "failed", reason });
      expect(yield* idle.launchesHeld).toBe(false);
      expect(idle.updates.length).toBe(1);

      idle.work.blockers = [busy];
      yield* idle.request({ targetVersion: "1.1.0" });
      yield* TestClock.adjust("2 seconds");
      expect(yield* idle.state).toEqual(waitingFor(busyWork));
    }),
  );
});
