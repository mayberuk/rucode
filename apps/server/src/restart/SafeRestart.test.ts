import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as BootService from "../cloud/bootService.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import { ActivationRefusedError } from "../launchFence/ActivationGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import closedRecord from "../launchFence/testdata/records/closed.json" with { type: "json" };
import * as SafeRestart from "./SafeRestart.ts";

const STARTED_AT = "2026-12-10T11:00:00.000Z";
const REQUESTED_AT = "2026-12-10T11:30:00.000Z";
const DEADLINE = "2026-12-10T12:00:00.000Z";
const THIRTY_MINUTES = 30 * 60_000;

const turn: RestartGuard.RestartBlocker = {
  kind: "turn",
  threadId: ThreadId.make("thread:busy"),
  title: "Busy thread",
};
const shell: RestartGuard.RestartBlocker = {
  kind: "background_shell",
  threadId: ThreadId.make("thread:build"),
  title: "Build",
};
const part: RestartGuard.RestartBlocker = {
  kind: "dispatch_part",
  threadId: null,
  title: "Dispatch part",
};

type Blockers = Effect.Success<RestartGuard.RestartGuard["Service"]["restartBlockers"]>;
const listed = (...blockers: ReadonlyArray<RestartGuard.RestartBlocker>): Blockers => ({
  blockers,
  unreadable: [],
});
const unreadable: Blockers = { blockers: [], unreadable: ["dispatch_parts"] };

const idle: SafeRestart.SafeRestartStatus = {
  state: "idle",
  waitingFor: [],
  unreadable: [],
  deadline: null,
  serverStartedAt: STARTED_AT,
  lastOutcome: null,
};
const waitingFor = (
  ...blockers: ReadonlyArray<RestartGuard.RestartBlocker>
): SafeRestart.SafeRestartStatus => ({
  ...idle,
  state: "waiting",
  waitingFor: blockers,
  deadline: DEADLINE,
});
const restarting: SafeRestart.SafeRestartStatus = { ...idle, state: "restarting" };
const ended = (
  kind: SafeRestart.SafeRestartOutcome["kind"],
  message: string,
  ...blockers: ReadonlyArray<RestartGuard.RestartBlocker>
): SafeRestart.SafeRestartStatus => ({
  ...idle,
  lastOutcome: { kind, message, blockers, unreadable: [] },
});

const CANCELLED =
  "The restart was cancelled. Nothing was stopped, and new launches are allowed again.";
const TIMED_OUT =
  "It was not safe to restart within 30 minutes. Nothing was stopped, and new launches are allowed again.";
const UNEXPECTED = "The restart stopped unexpectedly. The server log has the details.";
const STILL_RUNNING =
  "The restart was handed to the service manager, but this server is still running 2 minutes later.";
const SKIPPED =
  "The RuCode service was not restarted: it is not installed, or it serves another RuCode home.";

interface Scenario {
  readonly blockers?: Effect.Effect<Blockers>;
  readonly restart?: BootService.BootService["Service"]["restart"];
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly platform?: NodeJS.Platform;
  readonly managed?: boolean;
  readonly enforced?: boolean;
  readonly fenceRecord?: string;
  readonly withoutLaunchHold?: boolean;
  readonly dpTooOld?: boolean;
  readonly stored?: Partial<RestartGuard.ProtectedWork>;
}

interface Harness {
  readonly service: SafeRestart.SafeRestart["Service"];
  readonly setBlockers: (blockers: Effect.Effect<Blockers>) => void;
  readonly restarts: () => number;
  readonly launchesRefused: Effect.Effect<boolean>;
  readonly removeFenceRecord: Effect.Effect<void>;
  readonly stopServer: Effect.Effect<void>;
}

const withRestart = <A, E>(scenario: Scenario, body: (harness: Harness) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* TestClock.setTime(Date.parse(STARTED_AT));

    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "safe-restart-fence-" });
    if (scenario.fenceRecord !== undefined) {
      yield* fs.writeFileString(path.join(dir, "scratch.json"), scenario.fenceRecord);
    }
    const live = yield* LaunchFence.make({
      dir,
      account: "scratch",
      enforced: scenario.enforced ?? false,
    });
    const fence: LaunchFence.LaunchFenceValue =
      scenario.withoutLaunchHold === true ? { enforced: live.enforced, read: live.read } : live;

    let blockers = scenario.blockers ?? Effect.succeed(listed());
    let restarts = 0;
    const bootService = BootService.BootService.of(
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The real service restarts this machine's RuCode; the other methods fail the test if a restart ever calls them.
      {
        restart: Effect.suspend(() => {
          restarts += 1;
          return scenario.restart ?? Effect.succeed("queued" as const);
        }),
        install: () => Effect.die("unexpected install"),
        startAfterExit: () => Effect.die("unexpected startAfterExit"),
        setStartAtBoot: () => Effect.die("unexpected setStartAtBoot"),
        lingerCommand: Effect.die("unexpected lingerCommand"),
        runningInsideService: true,
        withStopped: () => Effect.die("unexpected withStopped"),
        uninstall: Effect.die("unexpected uninstall"),
        status: Effect.die("unexpected status"),
      },
    );
    const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
      managed: scenario.managed ?? true,
      protocol: undefined,
      requestUpdate: () => Effect.die("unexpected requestUpdate"),
      prepareTrial: () => Effect.undefined,
    });
    const layer = SafeRestart.layer.pipe(
      Layer.provide(Layer.succeed(BootService.BootService, bootService)),
      Layer.provide(Layer.succeed(ServiceLauncherClient.ServiceLauncherClient, launcher)),
      Layer.provide(
        Layer.succeed(RestartGuard.RestartGuard, {
          ...RestartGuard.idle,
          restartBlockers: Effect.suspend(() => blockers),
          dpTooOld: Effect.succeed(scenario.dpTooOld ?? false),
          protectedWork: Effect.map(RestartGuard.idle.protectedWork, (work) => ({
            ...work,
            ...scenario.stored,
          })),
        }),
      ),
      Layer.provide(Layer.succeed(LaunchFence.LaunchFence, fence)),
      Layer.provide(Layer.succeed(HostProcess.Platform, scenario.platform ?? "linux")),
      Layer.provide(
        Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...scenario.config })),
        ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "safe-restart-" }))),
      ),
    );

    const scope = yield* Scope.make();
    const stopServer = Scope.close(scope, Exit.void);
    return yield* Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(layer, scope);
      yield* TestClock.setTime(Date.parse(REQUESTED_AT));
      return yield* body({
        service: Context.get(context, SafeRestart.SafeRestart),
        setBlockers: (next) => {
          blockers = next;
        },
        restarts: () => restarts,
        launchesRefused: LaunchFence.refuseLaunch.pipe(
          Effect.provideService(LaunchFence.LaunchFence, fence),
          Effect.isFailure,
        ),
        removeFenceRecord: Effect.orDie(fs.remove(path.join(dir, "scratch.json"))),
        stopServer,
      });
    }).pipe(Effect.ensuring(stopServer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const request = { waitMinutes: 30 };

it.effect("a request refuses new launches and returns the threads it waits for", () =>
  withRestart(
    { blockers: Effect.succeed(listed(turn, shell)) },
    ({ service, setBlockers, launchesRefused }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* service.status, idle);
        assert.isFalse(yield* launchesRefused);

        assert.deepStrictEqual(yield* service.request(request), waitingFor(turn, shell));
        assert.isTrue(yield* launchesRefused);

        setBlockers(Effect.succeed(listed(shell)));
        yield* TestClock.adjust(1_999);
        assert.deepStrictEqual(yield* service.status, waitingFor(turn, shell));
        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* service.status, waitingFor(shell));
      }),
  ),
);

it.effect("refuses launches and can be cancelled while the first read is still pending", () =>
  Effect.gen(function* () {
    const read = yield* Deferred.make<Blockers>();
    yield* withRestart(
      { blockers: Deferred.await(read) },
      ({ service, restarts, launchesRefused }) =>
        Effect.gen(function* () {
          const requesting = yield* Effect.forkChild(service.request(request));
          yield* TestClock.adjust(0);
          assert.deepStrictEqual(yield* service.status, waitingFor());
          assert.isTrue(yield* launchesRefused);
          assert.isUndefined(requesting.pollUnsafe());

          assert.deepStrictEqual(yield* service.cancel, ended("cancelled", CANCELLED));
          assert.isFalse(yield* launchesRefused);
          assert.deepStrictEqual(yield* Fiber.join(requesting), ended("cancelled", CANCELLED));
          yield* TestClock.adjust(THIRTY_MINUTES);
          assert.strictEqual(restarts(), 0);
        }),
    );
  }),
);

it.effect.each(["linux", "darwin"] as const)(
  "restarts once on %s, on the second read in a row that finds nothing running",
  (platform) =>
    withRestart({ platform }, ({ service, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* service.request(request), waitingFor());
        yield* TestClock.adjust(1_999);
        assert.strictEqual(restarts(), 0);
        assert.deepStrictEqual(yield* service.status, waitingFor());

        yield* TestClock.adjust(1);
        assert.strictEqual(restarts(), 1);
        assert.deepStrictEqual(yield* service.status, restarting);
        assert.isTrue(yield* launchesRefused);

        yield* TestClock.adjust(60_000);
        assert.strictEqual(restarts(), 1);
      }),
    ),
);

it.effect.each([
  { name: "a thread starts one more turn", unsafe: listed(turn) },
  { name: "only a background shell is running", unsafe: listed(shell) },
  { name: "only a dispatch part with no thread is running", unsafe: listed(part) },
  { name: "the running work cannot be read", unsafe: unreadable },
  {
    name: "only part of the running work can be read",
    unsafe: { ...unreadable, blockers: [turn] },
  },
])("starts counting again when $name between two safe reads", ({ unsafe }) =>
  withRestart({}, ({ service, setBlockers, restarts }) =>
    Effect.gen(function* () {
      yield* service.request(request);
      setBlockers(Effect.succeed(unsafe));
      yield* TestClock.adjust(10 * 60_000);
      assert.strictEqual(restarts(), 0);
      assert.deepStrictEqual(yield* service.status, {
        ...waitingFor(...unsafe.blockers),
        unreadable: unsafe.unreadable,
      });

      setBlockers(Effect.succeed(listed()));
      yield* TestClock.adjust(2_000);
      assert.strictEqual(restarts(), 0);
      yield* TestClock.adjust(2_000);
      assert.strictEqual(restarts(), 1);
    }),
  ),
);

it.effect("a second request returns the current status and starts nothing", () =>
  withRestart(
    { blockers: Effect.succeed(listed(turn)) },
    ({ service, setBlockers, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        const together = yield* Effect.all([service.request(request), service.request(request)], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(together, [waitingFor(turn), waitingFor(turn)]);
        yield* TestClock.adjust(60_000);
        assert.deepStrictEqual(yield* service.request({ waitMinutes: 240 }), waitingFor(turn));

        setBlockers(Effect.succeed(listed()));
        yield* TestClock.adjust(4_000);
        assert.deepStrictEqual(yield* service.request(request), restarting);
        yield* TestClock.adjust(60_000);
        assert.strictEqual(restarts(), 1);
        assert.isTrue(yield* launchesRefused);
      }),
  ),
);

it.effect.each([
  {
    name: "a thread still runs",
    blockers: listed(turn, shell),
    waitMinutes: 30,
    deadline: DEADLINE,
    message: TIMED_OUT,
  },
  {
    name: "running work cannot be read",
    blockers: { ...unreadable, blockers: [turn] },
    waitMinutes: 30,
    deadline: DEADLINE,
    message: `${TIMED_OUT} Some running work could not be read (dispatch_parts), so the list may be incomplete.`,
  },
  {
    name: "a shorter wait was asked for",
    blockers: listed(turn),
    waitMinutes: 5,
    deadline: "2026-12-10T11:35:00.000Z",
    message:
      "It was not safe to restart within 5 minutes. Nothing was stopped, and new launches are allowed again.",
  },
])("gives up at the deadline and allows launches when $name", (row) =>
  withRestart(
    { blockers: Effect.succeed(row.blockers) },
    ({ service, setBlockers, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        const { blockers, waitMinutes, deadline, message } = row;
        const waiting = {
          ...waitingFor(...blockers.blockers),
          unreadable: blockers.unreadable,
          deadline,
        };
        assert.deepStrictEqual(yield* service.request({ waitMinutes }), waiting);
        yield* TestClock.adjust(waitMinutes * 60_000 - 1);
        assert.deepStrictEqual(yield* service.status, waiting);
        assert.isTrue(yield* launchesRefused);

        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* service.status, {
          ...idle,
          lastOutcome: {
            kind: "timed-out",
            message,
            blockers: blockers.blockers,
            unreadable: blockers.unreadable,
          },
        });
        assert.isFalse(yield* launchesRefused);

        setBlockers(Effect.succeed(listed()));
        yield* TestClock.adjust(60_000);
        assert.strictEqual(restarts(), 0);
      }),
  ),
);

it.effect("a cancel allows launches again, stops the wait and leaves room for a new request", () =>
  withRestart(
    { blockers: Effect.succeed(listed(turn)) },
    ({ service, setBlockers, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* service.cancel, idle);
        yield* service.request(request);
        assert.deepStrictEqual(yield* service.cancel, ended("cancelled", CANCELLED, turn));
        assert.isFalse(yield* launchesRefused);
        setBlockers(Effect.succeed(listed()));
        yield* TestClock.adjust(THIRTY_MINUTES);
        assert.strictEqual(restarts(), 0);
        assert.deepStrictEqual(yield* service.cancel, ended("cancelled", CANCELLED, turn));

        assert.deepStrictEqual(yield* service.request(request), {
          ...waitingFor(),
          deadline: "2026-12-10T12:30:00.000Z",
        });
        assert.isTrue(yield* launchesRefused);
        yield* TestClock.adjust(2_000);
        assert.strictEqual(restarts(), 1);
      }),
  ),
);

it.effect("a cancel after the restart was handed over changes nothing", () =>
  withRestart({}, ({ service, launchesRefused }) =>
    Effect.gen(function* () {
      yield* service.request(request);
      yield* TestClock.adjust(2_000);
      assert.deepStrictEqual(yield* service.cancel, restarting);
      assert.isTrue(yield* launchesRefused);
    }),
  ),
);

it.effect.each([
  { name: "is skipped", restart: Effect.succeed("skipped" as const), message: SKIPPED },
  {
    name: "fails",
    restart: Effect.fail(new BootService.BootServiceUpdatePendingError({})),
    message: "A remote server update is still pending. Wait for it to finish, then retry.",
  },
  {
    name: "is refused by the enforced profile's own check",
    restart: Effect.fail(new ActivationRefusedError({ reason: "protected-work" })),
    message:
      "RuCode refused service activation. The running RuCode server still owes work or could not check that work.",
  },
  { name: "dies", restart: Effect.die(new Error("boom")), message: UNEXPECTED },
  { name: "is interrupted", restart: Effect.interrupt, message: UNEXPECTED },
])("allows launches and reports the failure when the restart $name", ({ restart, message }) =>
  withRestart({ restart }, ({ service, restarts, launchesRefused }) =>
    Effect.gen(function* () {
      yield* service.request(request);
      yield* TestClock.adjust(2_000);
      assert.deepStrictEqual(yield* service.status, ended("failed", message));
      assert.isFalse(yield* launchesRefused);
      yield* TestClock.adjust(THIRTY_MINUTES);
      assert.strictEqual(restarts(), 1);

      assert.strictEqual((yield* service.request(request)).state, "waiting");
    }),
  ),
);

it.effect.each([
  { name: "queued", outcome: "queued" as const, handoffMillis: 0 },
  { name: "restarted", outcome: "restarted" as const, handoffMillis: 0 },
  { name: "queued a minute after the call", outcome: "queued" as const, handoffMillis: 60_000 },
])(
  "allows launches again when this server still runs 2 minutes after the restart was $name",
  ({ outcome, handoffMillis }) => {
    const restart = Effect.as(Effect.sleep(handoffMillis), outcome);
    return withRestart({ restart }, ({ service, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        yield* service.request(request);
        yield* TestClock.adjust(2_000);
        yield* TestClock.adjust(handoffMillis);
        yield* TestClock.adjust(119_999);
        assert.deepStrictEqual(yield* service.status, restarting);
        assert.isTrue(yield* launchesRefused);

        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* service.status, ended("failed", STILL_RUNNING));
        assert.isFalse(yield* launchesRefused);
        assert.strictEqual(restarts(), 1);
      }),
    );
  },
);

it.effect("releases its own hold when an enforced profile's activation check refuses", () =>
  withRestart(
    {
      enforced: true,
      fenceRecord: JSON.stringify(closedRecord),
      restart: Effect.fail(new ActivationRefusedError({ reason: "protected-work" })),
    },
    ({ service, launchesRefused, removeFenceRecord }) =>
      Effect.gen(function* () {
        yield* service.request(request);
        yield* TestClock.adjust(2_000);
        assert.deepStrictEqual(
          yield* service.status,
          ended(
            "failed",
            "RuCode refused service activation. The running RuCode server still owes work or could not check that work.",
          ),
        );
        assert.isTrue(yield* launchesRefused);
        yield* removeFenceRecord;
        assert.isFalse(yield* launchesRefused);
      }),
  ),
);

it.effect("an enforced profile refuses a second request once the fence has expired", () =>
  withRestart(
    {
      enforced: true,
      fenceRecord: JSON.stringify({ ...closedRecord, expires_at: DEADLINE }),
      blockers: Effect.succeed(listed(turn)),
    },
    ({ service, restarts }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* service.request(request), waitingFor(turn));
        yield* service.cancel;
        yield* TestClock.adjust(THIRTY_MINUTES);

        const refused = yield* Effect.flip(service.request(request));
        assert.strictEqual(refused.reason, "fence-stale");
        assert.deepStrictEqual(yield* service.status, ended("cancelled", CANCELLED, turn));
        assert.strictEqual(restarts(), 0);
      }),
  ),
);

it.effect("allows launches again when reading the running work crashes", () =>
  withRestart(
    { blockers: Effect.succeed(listed(turn)) },
    ({ service, setBlockers, restarts, launchesRefused }) =>
      Effect.gen(function* () {
        yield* service.request(request);
        setBlockers(Effect.die(new Error("boom")));
        yield* TestClock.adjust(2_000);
        assert.deepStrictEqual(yield* service.status, ended("failed", UNEXPECTED, turn));
        assert.isFalse(yield* launchesRefused);

        assert.deepStrictEqual(yield* service.request(request), ended("failed", UNEXPECTED));
        assert.isFalse(yield* launchesRefused);
        assert.strictEqual(restarts(), 0);
      }),
  ),
);

it.effect("a shutdown while waiting releases the hold and restarts nothing", () =>
  withRestart(
    { blockers: Effect.succeed(listed(turn)) },
    ({ service, restarts, launchesRefused, stopServer }) =>
      Effect.gen(function* () {
        yield* service.request(request);
        yield* stopServer;
        assert.isFalse(yield* launchesRefused);
        assert.strictEqual(restarts(), 0);
      }),
  ),
);

it.effect("the shutdown the restart causes keeps refusing launches until the process ends", () =>
  withRestart({}, ({ service, launchesRefused, stopServer }) =>
    Effect.gen(function* () {
      yield* service.request(request);
      yield* TestClock.adjust(2_000);
      yield* stopServer;
      assert.isTrue(yield* launchesRefused);
    }),
  ),
);

const devUrl = new URL("http://localhost:5733");
const refusals: ReadonlyArray<{
  readonly name: string;
  readonly scenario: Scenario;
  readonly reason: string;
  readonly message: string;
  readonly launchesRefused?: boolean;
}> = [
  {
    name: "the desktop app runs this server",
    scenario: { config: { mode: "desktop", desktopBootstrapToken: "bootstrap" }, managed: false },
    reason: "desktop-app-hosted",
    message:
      "The RuCode desktop app runs this server, so the background service cannot restart it.",
  },
  {
    name: "this is a development server",
    scenario: { config: { devUrl } },
    reason: "dev-server",
    message: "A development server is not run by the RuCode service, so it cannot be restarted.",
  },
  {
    name: "this server runs on Windows",
    scenario: { platform: "win32" },
    reason: "unsupported-platform",
    message: "Restarting the background service from RuCode does not work on Windows.",
  },
  {
    name: "the service launcher did not start this server",
    scenario: { managed: false },
    reason: "not-managed",
    message: "This server was not started by the RuCode service, so nothing would start it again.",
  },
  {
    name: "launches cannot be held",
    scenario: { withoutLaunchHold: true },
    reason: "no-launch-hold",
    message: "This server cannot refuse new launches, so it cannot restart safely.",
  },
  {
    name: "dp is too old to report running parts",
    scenario: { dpTooOld: true },
    reason: "dp-too-old",
    message:
      "The installed dp is too old to report running dispatch parts, so it would never be safe to restart. Update the dispatch plugin, then try again.",
  },
  ...(
    [
      { queuedRuns: 2, heldRuns: 0, pullRequestWatches: 0 },
      { queuedRuns: 0, heldRuns: 1, pullRequestWatches: 0 },
      { queuedRuns: 0, heldRuns: 0, pullRequestWatches: 3 },
    ] as const
  ).map((stored) => ({
    name: `an enforced profile holds stored work ${JSON.stringify(stored)}`,
    scenario: { enforced: true, fenceRecord: JSON.stringify(closedRecord), stored },
    reason: "stored-work",
    message: `A restart on this account also needs no stored work, which does not clear while launches are refused. Delete the queued messages, or open the fence with dp fence and let them run (send any that are held), and stop the pull request watches. Then close the fence and try again. Threads with queued runs: ${stored.queuedRuns}. Held runs: ${stored.heldRuns}. Pull request watches: ${stored.pullRequestWatches}.`,
    launchesRefused: true,
  })),
  {
    name: "an enforced profile holds no fence",
    scenario: { enforced: true },
    reason: "fence-open",
    message:
      "A restart on this account needs a valid launch fence, but no fence is held. Take the fence with dp fence, then try again.",
  },
  {
    name: "an enforced profile's fence has expired",
    scenario: {
      enforced: true,
      fenceRecord: JSON.stringify({ ...closedRecord, expires_at: REQUESTED_AT }),
    },
    reason: "fence-stale",
    message:
      "A restart on this account needs a valid launch fence, but the fence has expired. Renew the fence with dp fence, then try again.",
    launchesRefused: true,
  },
  {
    name: "an enforced profile's fence cannot be read",
    scenario: { enforced: true, fenceRecord: "{" },
    reason: "fence-unreadable",
    message:
      "A restart on this account needs a valid launch fence, but the fence record cannot be read. Check the fence with dp fence, then try again.",
    launchesRefused: true,
  },
];

it.effect.each(refusals)("refuses the request and holds nothing when $name", (refusal) =>
  withRestart(refusal.scenario, ({ service, restarts, launchesRefused }) =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(service.request(request));
      assert.strictEqual(refused.reason, refusal.reason);
      assert.strictEqual(refused.message, refusal.message);
      assert.deepStrictEqual(yield* service.status, idle);
      assert.strictEqual(yield* launchesRefused, refusal.launchesRefused ?? false);
      yield* TestClock.adjust(60_000);
      assert.strictEqual(restarts(), 0);
    }),
  ),
);

it.effect("stored work does not refuse a restart on a profile that is not enforced", () =>
  withRestart({ stored: { queuedRuns: 2, pullRequestWatches: 1 } }, ({ service }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.request(request), waitingFor());
    }),
  ),
);

const logged = () => {
  const lines: Array<{ readonly message: unknown; readonly details: unknown }> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    const [text, details] = message as ReadonlyArray<unknown>;
    if (logLevel === "Info") lines.push({ message: text, details });
  });
  return { lines, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};
const HELD = {
  message: "A restart is waiting and new launches are refused",
  details: { waitMinutes: 30 },
};
const GIVEN_UP = "A restart was given up and new launches are allowed again";

it.effect.each([
  {
    kind: "cancelled",
    end: (service: SafeRestart.SafeRestart["Service"]) => service.cancel,
  },
  {
    kind: "timed-out",
    end: () => TestClock.adjust(THIRTY_MINUTES),
  },
])("logs the hold being taken and ending as $kind, with counts by kind", ({ kind, end }) => {
  const { lines, layer } = logged();
  return withRestart(
    { blockers: Effect.succeed({ blockers: [turn, turn, shell], unreadable: ["threads"] }) },
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.request(request);
        assert.deepStrictEqual(lines, [HELD]);
        yield* end(service);
        assert.deepStrictEqual(lines, [
          HELD,
          {
            message: GIVEN_UP,
            details: { kind, blockers: { turn: 2, background_shell: 1 }, unreadable: ["threads"] },
          },
        ]);
      }),
  ).pipe(Effect.provide(layer));
});

it.effect("logs the error when a restart fails", () => {
  const { lines, layer } = logged();
  const error = new BootService.BootServiceUpdatePendingError({});
  return withRestart({ restart: Effect.fail(error) }, ({ service }) =>
    Effect.gen(function* () {
      yield* service.request(request);
      yield* TestClock.adjust(2_000);
      assert.deepStrictEqual(lines.at(-1), {
        message: GIVEN_UP,
        details: { kind: "failed", blockers: {}, unreadable: [], error },
      });
    }),
  ).pipe(Effect.provide(layer));
});

it.effect("an enforced profile with a valid closed fence accepts the request", () =>
  withRestart(
    { enforced: true, fenceRecord: JSON.stringify(closedRecord) },
    ({ service, restarts }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* service.request(request), waitingFor());
        yield* TestClock.adjust(2_000);
        assert.strictEqual(restarts(), 1);
      }),
  ),
);
