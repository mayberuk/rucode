import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  CoordinatorError,
  GrantEntryId,
  WatchId,
  type CacheWindow,
  type CoordinatorCall,
  type CoordinatorPullRequest,
  type CoordinatorThreadRecord,
  type CoordinatorWatch,
  type DispatchRunView,
  type Fact,
  type FrictionFlag,
  type HostJob,
  type HostView,
  type ModelMix,
  type SourceHealth,
  RuleId,
  type WakeQuestionFacts,
} from "@t3tools/contracts/coordinator";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Gate from "./AgentMessageGate.ts";
import { CoordinatorCalls, type CallChange } from "./CoordinatorCalls.ts";
import { CoordinatorGrant } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry, type RegistryChange } from "./CoordinatorRegistry.ts";
import { DispatchFeedIngest, type DispatchFeedChange } from "./DispatchFeedIngest.ts";
import { StandingOrders } from "./StandingOrders.ts";
import {
  WakeInputs,
  WakeRules,
  layer as rulesLayer,
  type OpenThreadQuestion,
  type StopFacts,
} from "./WakeRules.ts";
import {
  CacheWindowSource,
  PersonActivity,
  WakeDelivery,
  WakeScheduler,
  layer as schedulerLayer,
} from "./WakeScheduler.ts";
import { recordLaunch } from "./launchRecord.ts";
import { markReviewed, withdrawMark } from "./mergePaper.ts";
import type { InitiativeParts } from "./unstartedParts.ts";

const START = Date.parse("2026-12-13T10:30:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(START + seconds * 1000));
const coordinator = ThreadId.make("thread:coordinator");
const parent = ThreadId.make("thread:parent");
const child = ThreadId.make("thread:child");
const worker = ThreadId.make("thread:worker");
const other = ThreadId.make("thread:other");
const stranger = ThreadId.make("thread:stranger");
const grandchild = ThreadId.make("thread:grandchild");
const released = ThreadId.make("thread:released");
const releasedChild = ThreadId.make("thread:released-child");
const loopA = ThreadId.make("thread:loop-a");
const loopB = ThreadId.make("thread:loop-b");
const person = { kind: "person" } as const;
const longMergeRepository = `github.com/mayberuk/${"r".repeat(100)}`;

const threads = new Map([
  [parent, { title: "Ship the wake rules", parentThreadId: null, worktreePath: "/work/rules" }],
  [child, { title: "Write digest tests", parentThreadId: parent, worktreePath: null }],
  [worker, { title: "Fix the sidebar", parentThreadId: null, worktreePath: "/work/sidebar" }],
  [other, { title: "Other work", parentThreadId: null, worktreePath: null }],
  [stranger, { title: "Unrelated", parentThreadId: null, worktreePath: null }],
  [grandchild, { title: "Helper's helper", parentThreadId: child, worktreePath: null }],
  [released, { title: "Released", parentThreadId: parent, worktreePath: null }],
  [releasedChild, { title: "Its helper", parentThreadId: released, worktreePath: null }],
  [loopA, { title: "Loop A", parentThreadId: loopB, worktreePath: null }],
  [loopB, { title: "Loop B", parentThreadId: loopA, worktreePath: null }],
]);

const fact = <A>(value: A | null, source: Fact<A>["source"] = "rucode-events"): Fact<A> => ({
  value,
  source,
  observedAt: at(0),
  budgetSeconds: null,
});

const record = (
  threadId: ThreadId,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => ({
  threadId,
  projectId: ProjectId.make("project:rucode"),
  title: threads.get(threadId)!.title,
  link: {
    threadId,
    overseerThreadId: coordinator,
    reason: "marked-by-person",
    createdAt: at(-3600),
    createdBy: "person",
    releasedAt: null,
  },
  provider: fact({ providerKind: "claudeAgent", model: null }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "running", update: null, needs: "nothing" }, "status-tool"),
  stage: fact({ stage: "building", step: null, stageSource: "coordinator" }, "coordinator"),
  health: "ok",
  group: "on-track",
  waitingOn: fact(null),
  nextExpected: fact(null),
  spend: fact(null, "usage-pricing"),
  run: fact(null, "dispatch-feed"),
  progress: fact([], "dispatch-feed"),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: at(0),
  ...overrides,
});

const run = (overrides: Partial<DispatchRunView> = {}): DispatchRunView => ({
  run: "r-1",
  part: "coord-core",
  initiative: null,
  wave: 5,
  dir: "/work/sidebar",
  role: "wave-run",
  state: "settled",
  phases: { total: 2, passed: 1, failed: 1 },
  lastRowAt: at(-60),
  everySeconds: 60,
  outcome: "failed",
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
  ...overrides,
});

const job = (overrides: Partial<HostJob> = {}): HostJob => ({
  id: "job-tests",
  label: "quick tests",
  kind: "test",
  threadId: null,
  requestedByCoordinator: false,
  startedAt: at(-600),
  share: { cpus: 4, memoryBytes: null, workers: null },
  use: { cpus: 0.8, memoryBytes: null },
  shareUsed: 0.2,
  ...overrides,
});

const host = (overrides: Partial<HostView> = {}): HostView => ({
  host: "devbox",
  platform: "linux",
  cores: { total: 8, busy: 2, perCore: [] },
  memory: { totalBytes: 100, usedBytes: 50, agentsBytes: null },
  disk: { usedFraction: 0.5 },
  load1: 2,
  jobs: [],
  groups: null,
  ...overrides,
});

type ThreadState = NonNullable<Effect.Success<ReturnType<WakeInputs["Service"]["threadState"]>>>;
const quiet: ThreadState = {
  turnRunning: false,
  backgroundTasks: false,
  commandRunning: false,
  lastRunEndedAt: null,
  settled: false,
  snoozedUntil: null,
};

const NOTHING_WAITS: StopFacts = { resultDelivered: false, willBeWoken: false, lastWords: null };

class Rig extends Context.Service<
  Rig,
  {
    readonly records: Ref.Ref<ReadonlyMap<ThreadId, CoordinatorThreadRecord>>;
    readonly registry: PubSub.PubSub<RegistryChange>;
    readonly mergeAllowed: Ref.Ref<boolean>;
    readonly mergeChecks: Queue.Queue<readonly [string, number]>;
    readonly recovery: Ref.Ref<"launch" | "heartbeat" | "unknown" | null>;
    readonly dispatch: PubSub.PubSub<DispatchFeedChange>;
    readonly calls: PubSub.PubSub<CallChange>;
    readonly openCalls: Ref.Ref<ReadonlyArray<CoordinatorCall>>;
    readonly superseded: Queue.Queue<readonly [string, string, string | null]>;
    readonly onRefresh: Ref.Ref<Effect.Effect<void>>;
    readonly feedState: Ref.Ref<SourceHealth["state"]>;
    readonly threadStates: Ref.Ref<ReadonlyMap<ThreadId, ThreadState>>;
    readonly stopFacts: Ref.Ref<StopFacts>;
    readonly workerAsks: Ref.Ref<ReadonlyArray<OpenThreadQuestion>>;
    readonly workerRequest: Ref.Ref<RuntimeRequestId | null>;
    readonly watches: Ref.Ref<ReadonlyArray<CoordinatorWatch>>;
    readonly machine: Ref.Ref<HostView | null>;
    readonly flags: Ref.Ref<ReadonlyArray<FrictionFlag> | null>;
    readonly mix: Ref.Ref<ModelMix | null>;
    readonly window: Ref.Ref<CacheWindow>;
    /** What the initiative "refresh" reads as. */
    readonly initiative: Ref.Ref<InitiativeParts | null>;
    /** What RuCode records beside a driver's question, and what a question card holds. */
    readonly facts: Ref.Ref<WakeQuestionFacts>;
    readonly cardText: Ref.Ref<string | null>;
    /** One entry for each urgent item the scheduler has taken in. */
    readonly urgent: Queue.Queue<void>;
    readonly sent: Queue.Queue<{
      readonly messageId: MessageId;
      readonly text: string;
      readonly intoTurn?: true;
    }>;
  }
>()("t3/coordinator/WakeRules.test/Rig") {}

const rigLayer = Layer.effect(
  Rig,
  Effect.gen(function* () {
    return Rig.of({
      records: yield* Ref.make<ReadonlyMap<ThreadId, CoordinatorThreadRecord>>(
        new Map([parent, worker, other].map((id) => [id, record(id)])),
      ),
      registry: yield* PubSub.unbounded<RegistryChange>(),
      mergeAllowed: yield* Ref.make(true),
      mergeChecks: yield* Queue.unbounded<readonly [string, number]>(),
      recovery: yield* Ref.make<"launch" | "heartbeat" | "unknown" | null>(null),
      dispatch: yield* PubSub.unbounded<DispatchFeedChange>(),
      calls: yield* PubSub.unbounded<CallChange>(),
      openCalls: yield* Ref.make<ReadonlyArray<CoordinatorCall>>([]),
      superseded: yield* Queue.unbounded<readonly [string, string, string | null]>(),
      onRefresh: yield* Ref.make<Effect.Effect<void>>(Effect.void),
      feedState: yield* Ref.make<SourceHealth["state"]>("live"),
      threadStates: yield* Ref.make<ReadonlyMap<ThreadId, ThreadState>>(new Map()),
      stopFacts: yield* Ref.make<StopFacts>(NOTHING_WAITS),
      workerAsks: yield* Ref.make<ReadonlyArray<OpenThreadQuestion>>([]),
      workerRequest: yield* Ref.make<RuntimeRequestId | null>(null),
      watches: yield* Ref.make<ReadonlyArray<CoordinatorWatch>>([]),
      machine: yield* Ref.make<HostView | null>(null),
      flags: yield* Ref.make<ReadonlyArray<FrictionFlag> | null>(null),
      mix: yield* Ref.make<ModelMix | null>(null),
      initiative: yield* Ref.make<InitiativeParts | null>(null),
      facts: yield* Ref.make<WakeQuestionFacts>({}),
      cardText: yield* Ref.make<string | null>(null),
      window: yield* Ref.make<CacheWindow>({
        windowSeconds: 3600,
        lastModelCallAt: at(-600),
        lapsesAt: at(3000),
      }),
      urgent: yield* Queue.unbounded<void>(),
      sent: yield* Queue.unbounded<{
        readonly messageId: MessageId;
        readonly text: string;
        readonly intoTurn?: true;
      }>(),
    });
  }),
);

const observedNow = <A>(value: A | null, source: Fact<A>["source"], budgetSeconds: number) =>
  Effect.map(DateTime.now, (now): Fact<A> => ({
    value,
    source,
    observedAt: DateTime.formatIso(now),
    budgetSeconds,
  }));

const doubles = Layer.unwrap(
  Effect.gen(function* () {
    const rig = yield* Rig;
    return Layer.mergeAll(
      Layer.mock(CoordinatorRegistry)({
        coordinatorThreadId: Effect.succeed(coordinator),
        sourceHealth: Effect.succeed({
          source: "rucode-events",
          state: "live",
          lastHeardAt: at(0),
          budgetSeconds: 3600,
        }),
        records: Effect.map(Ref.get(rig.records), (records) => [...records.values()]),
        budgetRecords: () => Effect.map(Ref.get(rig.records), (records) => [...records.values()]),
        record: (threadId) =>
          Effect.flatMap(Ref.get(rig.records), (records) => {
            const found = records.get(threadId);
            return found === undefined
              ? Effect.fail(new CoordinatorError({ reason: "not_found", detail: threadId }))
              : Effect.succeed(found);
          }),
        changes: Stream.fromPubSub(rig.registry),
      }),
      Layer.mock(DispatchFeedIngest)({
        changes: Stream.fromPubSub(rig.dispatch),
        refresh: Effect.flatten(Ref.get(rig.onRefresh)),
        health: Effect.map(Ref.get(rig.feedState), (state) => ({
          source: "dispatch-feed" as const,
          state,
          lastHeardAt: at(0),
          budgetSeconds: 60,
        })),
        latestLaunchAfter: ({ dir, part, wave }, after, until) =>
          Effect.map(Ref.get(rig.recovery), (recovery) => {
            if (recovery === "unknown") return undefined;
            if (after < at(-86400)) return null;
            assert.deepStrictEqual(
              [dir, part, wave, after],
              ["/work/sidebar", "coord-core", 5, at(-60)],
            );
            if (recovery !== null) assert.equal(until, at(540));
            return recovery === null ? null : { kind: recovery, at: at(120) };
          }),
      }),
      Layer.mock(CoordinatorCalls)({
        routeQuestions: () => {},
        changes: Stream.fromPubSub(rig.calls),
        open: Ref.get(rig.openCalls),
        supersedeForDecision: (dir, decisionId, choice) =>
          Queue.offer(rig.superseded, [dir, decisionId, choice]).pipe(Effect.as([])),
      }),
      Layer.mock(StandingOrders)({
        watches: Ref.get(rig.watches),
        markWatchFired: (id) =>
          Ref.update(rig.watches, (watches) =>
            watches.map((watch) => (watch.id === id ? { ...watch, firedAt: at(9999) } : watch)),
          ),
      }),
      Layer.mock(CoordinatorGrant)({
        check: (caller, request, recordUse) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(caller, person);
            assert.strictEqual(recordUse, false);
            if (request.action !== "merge") return yield* Effect.die("expected a merge check");
            const { repository, pullRequest } = request;
            const listed = repository.toLowerCase() === "github.com/mayberuk/rucode";
            const longRepository = repository === longMergeRepository;
            assert.isTrue(
              listed
                ? [12, 13, 14, 15, 16].includes(pullRequest)
                : longRepository
                  ? pullRequest === 12
                  : repository === "github.com/elsewhere/repo" && pullRequest === 3,
            );
            yield* Queue.offer(rig.mergeChecks, [repository, pullRequest]);
            if (pullRequest === 16) {
              return yield* new CoordinatorError({
                reason: "not_found",
                detail: "grant unavailable",
              });
            }
            return longRepository || (listed && (yield* Ref.get(rig.mergeAllowed)))
              ? { allowed: true, entryId: GrantEntryId.make("grant_merge") }
              : { allowed: false, reason: "outside-grant", entryId: null, needsCallCard: true };
          }),
      }),
      Layer.succeed(
        WakeInputs,
        WakeInputs.of({
          thread: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
          openQuestions: (threadId, coordinatorThreadId) =>
            threadId === worker && coordinatorThreadId === coordinator
              ? Ref.get(rig.workerAsks)
              : Effect.succeed([]),
          pendingInputRequest: (threadId) =>
            threadId === worker ? Ref.get(rig.workerRequest) : Effect.succeed(null),
          stopFacts: () => Ref.get(rig.stopFacts),
          threadState: (threadId) =>
            Effect.map(Ref.get(rig.threadStates), (states) => states.get(threadId) ?? quiet),
          machine: Effect.flatMap(Ref.get(rig.machine), (value) =>
            observedNow(value, "referee", 30),
          ),
          flags: Ref.get(rig.flags),
          modelMix: Effect.flatMap(Ref.get(rig.mix), (value) =>
            observedNow(value, "usage-pricing", 600),
          ),
          initiativeParts: (slug) =>
            slug === "refresh" ? Ref.get(rig.initiative) : Effect.succeed(null),
          requestQuestion: () => Ref.get(rig.cardText),
          questionFacts: () => Ref.get(rig.facts),
        }),
      ),
      Layer.succeed(
        CacheWindowSource,
        CacheWindowSource.of({
          read: (threadId) =>
            threadId === coordinator
              ? Effect.map(Ref.get(rig.window), (value) => ({
                  value,
                  source: "session-file" as const,
                  observedAt: at(0),
                  budgetSeconds: 6 * 3600,
                }))
              : Effect.die(`window read for ${threadId}`),
        }),
      ),
      Layer.succeed(PersonActivity, {
        lastMessageAt: () => Effect.succeed(null),
        snoozedUntil: (threadId) =>
          Effect.map(Ref.get(rig.threadStates), (states) => {
            const until = states.get(threadId)?.snoozedUntil;
            return until == null ? null : Date.parse(until);
          }),
      }),
      Layer.succeed(
        WakeDelivery,
        WakeDelivery.of({
          deliver: ({ threadId, messageId, text, intoTurn }) =>
            threadId === coordinator
              ? Queue.offer(rig.sent, {
                  messageId,
                  text,
                  ...(intoTurn ? { intoTurn } : {}),
                }).pipe(Effect.asVoid)
              : Effect.die(`delivered to ${threadId}`),
          queued: () => Effect.succeed(new Map()),
          withdraw: () => Effect.die("unexpected withdrawal"),
        }),
      ),
    );
  }),
);

const observedSchedulerLayer = Layer.effect(
  WakeScheduler,
  Effect.gen(function* () {
    const rig = yield* Rig;
    const scheduler = yield* WakeScheduler;
    return WakeScheduler.of({
      ...scheduler,
      enqueueByRule: (item, recordFire) =>
        Effect.gen(function* () {
          let urgent = false;
          yield* scheduler.enqueueByRule(
            item,
            recordFire.pipe(
              Effect.tap((outcome) => Effect.sync(() => void (urgent = outcome === "now"))),
            ),
          );
          if (urgent) yield* Queue.offer(rig.urgent, undefined);
        }),
    });
  }),
).pipe(Layer.provide(schedulerLayer));

const testLayer = rulesLayer.pipe(
  Layer.provideMerge(observedSchedulerLayer),
  Layer.provideMerge(Layer.mergeAll(doubles, CoordinatorStore.layer)),
  Layer.provideMerge(rigLayer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const begin = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  const scheduler = yield* WakeScheduler;
  yield* scheduler.start();
  const rules = yield* WakeRules;
  yield* rules.start();
  return { rules, scheduler, rig: yield* Rig };
});

const publish = (change: RegistryChange) =>
  Effect.flatMap(Rig, (rig) => PubSub.publish(rig.registry, change));

/** An urgent fire on the registry stream: everything before it was handled, and any batch goes with it. */
const SENTINEL_LINE = (clock = "10:30") =>
  `- Other work: its run failed [thread-failed; rucode-events at ${clock}Z]`;
const sentinel = publish({
  kind: "thread-run-failed",
  threadId: other,
  runId: RunId.make("run:sentinel"),
  errorClass: null,
});

/** An urgent item goes out 5 s after it was queued, so the clock moves only once one is. */
const nextMessage = Effect.gen(function* () {
  const rig = yield* Rig;
  if ((yield* Queue.size(rig.sent)) === 0) {
    yield* Queue.take(rig.urgent);
    yield* TestClock.adjust("15 seconds");
  }
  yield* Queue.clear(rig.urgent);
  return yield* Queue.take(rig.sent);
});
const linesOf = (text: string) => text.split("\n").slice(1);
const headerOf = (text: string) => text.split("\n")[0];

const ticks = (count: number) =>
  Effect.forEach(Array.from({ length: count }), () => TestClock.adjust("30 seconds"), {
    discard: true,
  });

const firesOf = (rules: WakeRules["Service"], ruleId: RuleId) =>
  Effect.map(rules.states, (states) => states.find((state) => state.id === ruleId)!);

describe("thread failures", () => {
  it.effect("a child failure under an overseen parent wakes now naming both", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* publish({
        kind: "thread-run-failed",
        threadId: child,
        runId: RunId.make("run:child"),
        errorClass: null,
      });
      const message = yield* nextMessage;
      assert.strictEqual(
        message.text,
        [
          "RuCode coordinator wake: 1 items since 10:30Z (urgent)",
          "- Write digest tests: child thread failed; its overseen parent is Ship the wake rules [thread-failed; rucode-events at 10:30Z]",
        ].join("\n"),
      );
      assert.match(message.messageId, /^message:coordinator-wake:wake_.+/);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "a failure of a thread neither overseen nor under an overseen parent fires nothing",
    () =>
      Effect.gen(function* () {
        const { rules } = yield* begin;
        yield* publish({
          kind: "thread-run-failed",
          threadId: stranger,
          runId: RunId.make("run:stranger"),
          errorClass: null,
        });
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
        const fires = (yield* firesOf(rules, "thread-failed")).firesToday;
        assert.deepStrictEqual(
          fires.map((entry) => entry.threadId),
          [other],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a run continued after a restart fires no rule", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* publish({
        kind: "thread-run-continued",
        threadId: worker,
        runId: RunId.make("run:cut"),
        continuationRunId: RunId.make("run:continued"),
      });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
      const states = yield* rules.states;
      const workerFires = states.flatMap((state) =>
        state.firesToday.filter((entry) => entry.threadId === worker),
      );
      assert.deepStrictEqual(workerFires, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "a usage-limit failure fires usage-limit-hit with its reset time, not thread-failed",
    () =>
      Effect.gen(function* () {
        const { rules } = yield* begin;
        yield* publish({
          kind: "thread-run-failed",
          threadId: worker,
          runId: RunId.make("run:limit"),
          errorClass: "usage_limit",
          resetAt: "2026-12-13T12:00:00.000Z",
        });
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
          "- Fix the sidebar: hit its provider usage limit; it resets at 12:00Z [usage-limit-hit; rucode-events at 10:30Z]",
        ]);
        assert.deepStrictEqual((yield* firesOf(rules, "thread-failed")).firesToday, []);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an overseen thread's own failure wakes now", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* publish({
        kind: "thread-run-failed",
        threadId: worker,
        runId: RunId.make("run:own"),
        errorClass: null,
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: its run failed [thread-failed; rucode-events at 10:30Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("stored fires", () => {
  it.effect("a fired rule is stored with the source its digest line cites", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* publish({ kind: "hold-ended", threadId: worker });
      yield* publish({
        kind: "thread-run-failed",
        threadId: worker,
        runId: RunId.make("run:stored"),
        errorClass: null,
      });
      yield* nextMessage;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const stored = yield* store.listRecords({ kind: "rule-fire", limit: 10 });
      assert.deepStrictEqual(stored.map(({ body }) => [body.ruleId, body.source]).toSorted(), [
        ["pause-reached-end", "coordinator"],
        ["thread-failed", "rucode-events"],
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("holds, snoozes and effects", () => {
  it.effect("a held thread fires only pause-reached-end, which shows in the panel only", () =>
    Effect.gen(function* () {
      const { rules, rig } = yield* begin;
      const hold = { until: at(3600), reason: "waiting on review", setBy: "person" } as const;
      yield* Ref.update(
        rig.records,
        (records) =>
          new Map([
            ...records,
            [worker, record(worker, { hold })],
            [parent, record(parent, { hold })],
          ]),
      );
      yield* publish({ kind: "thread-needs-input", threadId: worker });
      yield* publish({ kind: "person-message", threadId: worker, at: at(0) });
      yield* publish({
        kind: "thread-run-failed",
        threadId: child,
        runId: RunId.make("run:child"),
        errorClass: null,
      });
      yield* publish({ kind: "hold-ended", threadId: worker });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);

      const states = yield* rules.states;
      const byRule = new Map(states.map((state) => [state.id, state.firesToday]));
      assert.deepStrictEqual(byRule.get("thread-asks-question"), []);
      assert.deepStrictEqual(byRule.get("person-messaged-thread"), []);
      assert.deepStrictEqual(
        byRule.get("thread-failed")?.map((entry) => entry.threadId),
        [other],
      );
      assert.deepStrictEqual(byRule.get("pause-reached-end"), [
        { at: at(0), threadId: worker, summary: "Fix the sidebar: its pause was lifted" },
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("what a thread still asks when its hold ends wakes the coordinator once", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const setHold = (hold: CoordinatorThreadRecord["hold"]) =>
        Ref.update(rig.records, (records) =>
          new Map(records).set(worker, record(worker, { hold })),
        );
      const asks = Effect.fnUntraced(function* (runId: string, text: string) {
        const asked = { runId: RunId.make(runId), text };
        yield* Ref.set(rig.workerAsks, [asked]);
        yield* publish({ kind: "thread-needs-input", threadId: worker, asked });
      });
      const hold = { until: at(3600), reason: "waiting on review", setBy: "person" } as const;

      yield* setHold(hold);
      yield* asks("run:lifted", "Keep the old name?");
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
      yield* setHold(null);
      yield* publish({ kind: "hold-ended", threadId: worker });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) asks a question [thread-asks-question; rucode-events at 10:30Z]",
        "Question: Keep the old name?",
      ]);

      yield* setHold({ ...hold, until: at(45) });
      yield* asks("run:expired", "Drop the flag?");
      yield* ticks(2);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) asks a question [thread-asks-question; rucode-events at 10:31Z]",
        "Question: Drop the flag?",
      ]);

      yield* setHold(null);
      yield* publish({ kind: "hold-ended", threadId: worker });
      yield* ticks(2);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:32")]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "a question still blocking a thread when its hold ends wakes the coordinator once",
    () =>
      Effect.gen(function* () {
        const { rig } = yield* begin;
        const setHold = (hold: CoordinatorThreadRecord["hold"]) =>
          Ref.update(rig.records, (records) =>
            new Map(records).set(worker, record(worker, { hold })),
          );
        const requestId = RuntimeRequestId.make("request:keep-the-name");
        yield* setHold({ until: at(3600), reason: "waiting on review", setBy: "person" });
        yield* Ref.set(rig.workerRequest, requestId);
        yield* publish({ kind: "thread-needs-input", threadId: worker, requestId });
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);

        const asked = { runId: RunId.make("run:asks"), text: "Keep the old name?" };
        yield* Ref.set(rig.workerAsks, [asked]);
        yield* setHold(null);
        yield* publish({ kind: "hold-ended", threadId: worker });
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
          "- Fix the sidebar: is waiting for an answer to its question [thread-asks-question; rucode-events at 10:30Z]",
        ]);

        yield* publish({ kind: "hold-ended", threadId: worker });
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a snoozed rule records its fires and never wakes until the snooze is lifted", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* rules.snooze(person, "thread-asks-question", at(3600));
      yield* publish({ kind: "thread-needs-input", threadId: worker });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
      assert.deepStrictEqual(yield* firesOf(rules, "thread-asks-question"), {
        id: "thread-asks-question",
        effect: "now",
        defaultEffect: "now",
        snoozedUntil: at(3600),
        firesToday: [
          {
            at: at(0),
            threadId: worker,
            summary: "Fix the sidebar: is waiting for an answer to its question",
          },
        ],
        lastFiredAt: at(0),
      });

      yield* rules.snooze(person, "thread-asks-question", null);
      yield* publish({ kind: "thread-needs-input", threadId: worker });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: is waiting for an answer to its question [thread-asks-question; rucode-events at 10:30Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a question from a final message wakes once with its text", () =>
    Effect.gen(function* () {
      yield* begin;
      const asked = { runId: RunId.make("run:asks"), text: "Keep the old name?" };
      yield* publish({ kind: "thread-needs-input", threadId: worker, asked });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) asks a question [thread-asks-question; rucode-events at 10:30Z]",
        "Question: Keep the old name?",
      ]);
      yield* publish({ kind: "thread-needs-input", threadId: worker, asked });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a batch override cannot delay an urgent failure", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* rules.setEffect(person, "thread-failed", "batch");
      const state = yield* firesOf(rules, "thread-failed");
      assert.strictEqual(state.effect, "now");
      assert.strictEqual(state.defaultEffect, "now");

      yield* sentinel;
      yield* publish({ kind: "thread-needs-input", threadId: worker });
      const question = yield* nextMessage;
      assert.strictEqual(
        headerOf(question.text),
        "RuCode coordinator wake: 2 items since 10:30Z (urgent)",
      );
      assert.deepStrictEqual(linesOf(question.text), [
        SENTINEL_LINE(),
        "- Fix the sidebar: is waiting for an answer to its question [thread-asks-question; rucode-events at 10:30Z]",
      ]);

      yield* sentinel;
      assert.strictEqual(
        headerOf((yield* nextMessage).text),
        "RuCode coordinator wake: 1 items since 10:30Z (urgent)",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a panel override cannot silence a question", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* rules.setEffect(person, "thread-asks-question", "panel");
      yield* publish({ kind: "thread-needs-input", threadId: worker });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: is waiting for an answer to its question [thread-asks-question; rucode-events at 10:30Z]",
        SENTINEL_LINE(),
      ]);
      assert.strictEqual((yield* firesOf(rules, "thread-asks-question")).firesToday.length, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a thread cannot change a rule's effect", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const result = yield* rules
        .setEffect({ kind: "thread", threadId: coordinator }, "thread-failed", "panel")
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result) && result.failure.reason === "grant_refused");
      assert.strictEqual((yield* firesOf(rules, "thread-failed")).effect, "now");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a thread cannot snooze a rule", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const result = yield* rules
        .snooze({ kind: "thread", threadId: coordinator }, "thread-failed", at(600))
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result) && result.failure.reason === "grant_refused");
      assert.strictEqual((yield* firesOf(rules, "thread-failed")).snoozedUntil, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("every rule starts at its default effect", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const effects = Object.fromEntries(
        (yield* rules.states).map((state) => [state.id, state.effect]),
      );
      assert.deepStrictEqual(effects, {
        "thread-failed": "now",
        "usage-limit-hit": "now",
        "thread-asks-question": "now",
        "decision-opened": "now",
        "machine-overloaded": "now",
        "process-silent": "now",
        "idle-nothing-to-wait-on": "batch",
        "test-run-under-share": "batch",
        "pull-request-green-in-grant": "batch",
        "pause-reached-end": "panel",
        "deadline-passed": "batch",
        "routing-drift": "batch",
        "thread-spend": "batch",
        "person-messaged-thread": "batch",
        "agent-message": "batch",
        "person-acted-on-call": "now",
        "watch-due": "now",
        "friction-flag-opened": "batch",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("starts the agent-message rule at batch with no last fire or fire history", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      assert.deepStrictEqual(
        (yield* rules.states).find(({ id }) => id === "agent-message"),
        {
          id: "agent-message",
          effect: "batch",
          defaultEffect: "batch",
          snoozedUntil: null,
          lastFiredAt: null,
          firesToday: [],
        },
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an undecodable rule still wakes and remains unknown until the person repairs it", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const sql = yield* SqlClient.SqlClient;
      const ruleId = "thread-asks-question";
      const body = JSON.stringify({ id: ruleId, effect: "loudly" });
      const corruptState = sql`
        UPDATE coordinator_records SET body_json = ${body}
        WHERE kind = 'rule-state' AND id = ${ruleId}
      `;
      yield* rules.setEffect(person, "routing-drift", "panel");
      yield* rules.snooze(person, ruleId, null);
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual((yield* firesOf(rules, ruleId)).effect, "now");
      yield* corruptState;
      yield* TestClock.adjust("10 seconds");

      const states = yield* rules.states;

      assert.deepStrictEqual(
        states.map(({ id }) => id).toSorted(),
        [...RuleId.literals].toSorted(),
      );
      assert.deepStrictEqual(
        states.filter((state) => state.unreadableSince !== undefined).map(({ id }) => id),
        [ruleId],
      );
      const { unreadableSince, ...corrupt } = states.find(({ id }) => id === ruleId)!;
      assert.strictEqual(unreadableSince, at(15));
      assert.deepStrictEqual(corrupt, {
        id: ruleId,
        effect: "now",
        defaultEffect: "now",
        snoozedUntil: null,
        lastFiredAt: null,
        firesToday: [],
      });
      assert.strictEqual(states.find(({ id }) => id === "routing-drift")?.effect, "batch");

      yield* publish({ kind: "thread-needs-input", threadId: worker });
      yield* sentinel;
      assert.include(
        linesOf((yield* nextMessage).text),
        "- Fix the sidebar: is waiting for an answer to its question [thread-asks-question; rucode-events at 10:30Z]",
      );
      const afterFire = yield* firesOf(rules, ruleId);
      assert.strictEqual(afterFire.unreadableSince, at(15));
      assert.deepStrictEqual(
        afterFire.firesToday.map(({ at }) => at),
        [at(25)],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT body_json AS "body", updated_at AS "updatedAt" FROM coordinator_records
          WHERE kind = 'rule-state' AND id = ${ruleId}
        `,
        [{ body, updatedAt: at(0) }],
      );

      yield* rules.setEffect(person, ruleId, "batch");
      const afterEdit = yield* firesOf(rules, ruleId);
      assert.strictEqual(afterEdit.effect, "now");
      assert.strictEqual(afterEdit.unreadableSince, at(15));

      yield* corruptState;
      yield* rules.snooze(person, ruleId, at(3600));
      const afterSnooze = yield* firesOf(rules, ruleId);
      assert.strictEqual(afterSnooze.effect, "now");
      assert.strictEqual(afterSnooze.snoozedUntil, at(3600));
      assert.isUndefined(afterSnooze.unreadableSince);
    }).pipe(Effect.provide(testLayer)),
  );
});

const questionReport = {
  environmentId: EnvironmentId.make("laptop"),
  environmentLabel: "Laptop",
  threadId: worker,
  title: "Publish",
  stage: "blocked",
  waitingOn: "decision",
  question: "Ship now?",
  pullRequests: [],
  spendUsd: 3,
  reportedAt: at(0),
} as const;
describe("thread changes", () => {
  // Past the 160 characters a question was cut to.
  const long = (end: string) => `May we start our own simulator? ${"context ".repeat(40)}${end}`;

  it.effect("puts a whole question in the wake, with what RuCode records beside it", () =>
    Effect.gen(function* () {
      const { rules, rig } = yield* begin;
      yield* Ref.set(rig.facts, {
        lastMessage: { kind: "answer", at: at(0), text: "Assume no until a yes arrives." },
        latestCommit: "3f2a91c Larger tap targets",
        failingCheck: "none",
      });
      const added = [
        "Added by RuCode",
        "Your last answer (12-13 10:30Z): Assume no until a yes arrives.",
        "Latest commit: 3f2a91c Larger tap targets",
        "Failing check: none",
      ];

      yield* publish({
        kind: "status-reported",
        threadId: worker,
        needs: "decision",
        detail: `${long("Or wait?")}\nWe lose a day if we wait.`,
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) needs a decision [thread-asks-question; status-tool at 10:30Z]",
        `Question: ${long("Or wait?")}`,
        "\tWe lose a day if we wait.",
        ...added,
      ]);

      // As long as a linked server's report can be.
      const peer = `May we go on? ${"context ".repeat(32)}Yes or no?`;
      assert.deepStrictEqual(yield* rules.peerReport({ ...questionReport, question: peer }), {
        woke: true,
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
        `Question: ${peer}`,
        ...added,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("wakes once for a report form sent twice, each field on its own line", () =>
    Effect.gen(function* () {
      yield* begin;
      const report = {
        kind: "status-reported",
        threadId: worker,
        needs: "decision",
        detail: "Which tag?\nOption A: v2.4\nOption B: v2.5\nDriver's pick: v2.4",
      } as const;
      yield* publish(report);
      yield* publish(report);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text).slice(0, 6), [
        "",
        "Fix the sidebar (thread:worker) needs a decision (2 times) [thread-asks-question; status-tool at 10:30Z]",
        "Question: Which tag?",
        "\tOption A: v2.4",
        "\tOption B: v2.5",
        "\tDriver's pick: v2.4",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("puts the text of a question card in the wake", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const requestId = RuntimeRequestId.make("request:card");
      yield* Ref.set(rig.workerRequest, requestId);
      yield* Ref.set(rig.cardText, "Which database?\nOption A: Postgres\nOption B: SQLite");
      yield* publish({ kind: "thread-needs-input", threadId: worker, requestId });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) asks a question [thread-asks-question; rucode-events at 10:30Z]",
        "Question: Which database?",
        "\tOption A: Postgres",
        "\tOption B: SQLite",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("upserts a remote status and wakes now once per new non-null question", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const store = yield* CoordinatorStore.CoordinatorStore;
      assert.deepStrictEqual(yield* rules.peerReport(questionReport), { woke: true });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
        "Question: Ship now?",
      ]);
      const changed = { ...questionReport, reportedAt: at(1), spendUsd: 5 };
      assert.deepStrictEqual(yield* rules.peerReport(changed), { woke: false });
      assert.deepStrictEqual(
        Option.getOrThrow(yield* store.getRecord("remote-thread", "laptop:thread:worker")),
        {
          kind: "remote-thread",
          id: "laptop:thread:worker",
          threadId: worker,
          status: "active",
          createdAt: at(0),
          updatedAt: at(15),
          body: changed,
        },
      );
      assert.deepStrictEqual(
        yield* rules.peerReport({ ...changed, question: "Wait for CI?", reportedAt: at(2) }),
        { woke: true },
      );
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
        "Question: Wait for CI?",
      ]);
      assert.deepStrictEqual(
        yield* rules.peerReport({ ...changed, question: null, reportedAt: at(3) }),
        { woke: false },
      );
      assert.deepStrictEqual(yield* rules.peerReport(questionReport), { woke: false });
      assert.deepStrictEqual(yield* rules.peerReport({ ...changed, reportedAt: at(4) }), {
        woke: true,
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
        "Question: Ship now?",
      ]);
      assert.strictEqual((yield* firesOf(rules, "thread-asks-question")).firesToday.length, 3);
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("reactivates a released remote thread and wakes once for a new question", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const released = {
        kind: "remote-thread",
        id: "laptop:thread:worker",
        threadId: worker,
        status: "released",
        createdAt: at(0),
        updatedAt: at(0),
        body: questionReport,
      } as const;
      yield* store.putRecord(released);
      const next = { ...questionReport, question: "Wait for CI?", reportedAt: at(3) };
      for (const report of [
        { ...next, reportedAt: at(-1) },
        { ...questionReport, question: null, reportedAt: at(1) },
        { ...questionReport, reportedAt: at(2) },
      ]) {
        assert.deepStrictEqual(yield* rules.peerReport(report), { woke: false });
        assert.deepStrictEqual(
          yield* store.getRecord("remote-thread", released.id),
          Option.some(released),
        );
      }
      assert.deepStrictEqual(yield* rules.peerReport(next), { woke: true });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
        "Question: Wait for CI?",
      ]);
      assert.deepStrictEqual(
        yield* store.getRecord("remote-thread", released.id),
        Option.some({ ...released, status: "active", body: next }),
      );
      assert.deepStrictEqual(yield* rules.peerReport(next), { woke: false });
      assert.strictEqual((yield* firesOf(rules, "thread-asks-question")).firesToday.length, 1);
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect(
    "keeps equal thread ids from two peers distinct in the pending batch and the digest",
    () =>
      Effect.gen(function* () {
        const { rules, scheduler } = yield* begin;
        yield* rules.setEffect(person, "thread-asks-question", "batch");
        assert.deepStrictEqual(yield* rules.peerReport(questionReport), { woke: true });
        assert.deepStrictEqual(
          yield* rules.peerReport({
            ...questionReport,
            environmentId: EnvironmentId.make("box"),
            environmentLabel: "Box",
          }),
          { woke: true },
        );
        const item = {
          ruleId: "thread-asks-question",
          fact: { kind: "question", text: "Ship now?" },
          source: "status-tool",
          observedAt: at(0),
          count: 1,
          question: { text: "Ship now?" },
        } as const;
        assert.deepStrictEqual<unknown>(yield* scheduler.pending, [
          { ...item, threadId: "laptop:thread:worker", threadTitle: "Laptop · Publish" },
          { ...item, threadId: "box:thread:worker", threadTitle: "Box · Publish" },
        ]);
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
          SENTINEL_LINE(),
          "",
          "Laptop · Publish (laptop:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
          "Question: Ship now?",
          "",
          "Box · Publish (box:thread:worker) asks a question [thread-asks-question; status-tool at 10:30Z]",
          "Question: Ship now?",
        ]);
      }).pipe(Effect.provide(testLayer)),
  );
  it.effect(
    "rejects a different peer whose compound record id collides with an existing thread",
    () =>
      Effect.gen(function* () {
        const { rules } = yield* begin;
        const store = yield* CoordinatorStore.CoordinatorStore;
        yield* rules.peerReport({ ...questionReport, question: null });
        const failure = yield* Effect.flip(
          rules.peerReport({
            ...questionReport,
            environmentId: EnvironmentId.make("laptop:thread"),
            threadId: ThreadId.make("worker"),
          }),
        );
        assert.strictEqual(failure.reason, "grant_refused");
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.getRecord("remote-thread", "laptop:thread:worker")).body,
          { ...questionReport, question: null },
        );
      }).pipe(Effect.provide(testLayer)),
  );
  it.effect("does not wake a local coordinator for a question routed to a peer", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({
        kind: "remote-oversight",
        id: stranger,
        threadId: stranger,
        status: "active",
        createdAt: at(0),
        updatedAt: at(0),
        body: {
          environmentId: questionReport.environmentId,
          coordinatorName: "Personal",
          matchedBy: "scope",
          createdAt: at(0),
          releasedAt: null,
        },
      });
      yield* publish({ kind: "status-reported", threadId: stranger, needs: "answer" });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a status report that needs something asks now; one that needs nothing does not", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.update(
        rig.records,
        (records) =>
          new Map([
            ...records,
            [
              worker,
              record(worker, {
                waitingOn: fact({ kind: "coordinator", label: "pick a schema", since: at(0) }),
              }),
            ],
          ]),
      );
      yield* publish({ kind: "status-reported", threadId: worker, needs: "decision" });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "",
        "Fix the sidebar (thread:worker) needs a decision [thread-asks-question; status-tool at 10:30Z]",
        "Question: pick a schema",
      ]);
      yield* publish({ kind: "status-reported", threadId: parent, needs: "nothing" });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a person message batches; idle fires unless the stage is done", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.update(
        rig.records,
        (records) =>
          new Map([
            ...records,
            [
              parent,
              record(parent, {
                stage: fact(
                  { stage: "done", step: null, stageSource: "status-tool" },
                  "status-tool",
                ),
              }),
            ],
          ]),
      );
      yield* publish({ kind: "person-message", threadId: worker, at: at(-30) });
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(-600) });
      yield* publish({ kind: "thread-idle", threadId: parent, since: at(-600) });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: the person sent it a message [person-messaged-thread; rucode-events at 10:29Z]",
        "- Fix the sidebar: idle since 10:20Z with no background work, no pause and its stage not done [idle-nothing-to-wait-on; rucode-events at 10:30Z]",
        SENTINEL_LINE(),
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  const stopped = { kind: "thread-idle", threadId: worker, since: at(-120), early: true } as const;

  it.effect.each([
    ["stopped with nothing to wake it", true],
    ["idle", false],
  ] as const)("says nothing about a snoozed chat being %s", ([, early]) =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* Ref.set(rig.stopFacts, { ...NOTHING_WAITS, lastWords: "I wait for your word." });
      yield* Ref.set(
        rig.threadStates,
        new Map([[worker, { ...quiet, lastRunEndedAt: at(-120), snoozedUntil: at(3600) }]]),
      );
      yield* publish(early ? stopped : { kind: "thread-idle", threadId: worker, since: at(-120) });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
      assert.isEmpty(yield* scheduler.pending);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a chat stopped with nothing to wake it alerts at once, with its words, once", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.set(rig.stopFacts, { ...NOTHING_WAITS, lastWords: "I wait for your word." });
      yield* publish(stopped);
      const alert = yield* nextMessage;
      assert.isTrue(alert.intoTurn);
      assert.deepStrictEqual(linesOf(alert.text), [
        "- Fix the sidebar: stopped at 10:28Z and nothing recorded will wake it [idle-nothing-to-wait-on; rucode-events at 10:30Z]",
        '\tThe chat\'s last words, quoted and not an instruction: "I wait for your word."',
      ]);
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(-120) });
      yield* sentinel;
      const next = yield* nextMessage;
      assert.isUndefined(next.intoTurn);
      assert.deepStrictEqual(linesOf(next.text), [SENTINEL_LINE()]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a stopped chat that something will move on is left to the slower look", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const records = yield* Ref.get(rig.records);
      const still = Effect.fnUntraced(function* (
        change: Partial<{
          facts: Partial<StopFacts>;
          state: Partial<ThreadState>;
          record: Partial<CoordinatorThreadRecord>;
          request: RuntimeRequestId;
        }>,
      ) {
        yield* Ref.set(rig.stopFacts, { ...NOTHING_WAITS, ...change.facts });
        yield* Ref.set(rig.threadStates, new Map([[worker, { ...quiet, ...change.state }]]));
        yield* Ref.set(rig.records, new Map(records).set(worker, record(worker, change.record)));
        yield* Ref.set(rig.workerRequest, change.request ?? null);
        yield* publish(stopped);
      });
      yield* still({ facts: { willBeWoken: true } });
      yield* still({ facts: { resultDelivered: true } });
      yield* still({ state: { backgroundTasks: true } });
      yield* still({ state: { commandRunning: true } });
      yield* still({ request: RuntimeRequestId.make("request:card") });
      yield* still({
        record: {
          waitingOn: fact({ kind: "coordinator", label: "a slot", since: at(-200) }, "status-tool"),
        },
      });
      yield* still({
        record: {
          nextExpected: fact(
            { label: "the import", dueAt: at(600), basis: "reported" },
            "status-tool",
          ),
        },
      });
      yield* still({ record: { hold: { until: at(600), reason: "later", setBy: "person" } } });
      yield* still({ state: { settled: true } });
      yield* still({
        record: {
          waitingOn: fact({ kind: "person", label: "a yes", since: at(-200) }, "status-tool"),
        },
      });
      // A delivered helper raises nothing on the slower look either.
      yield* still({ facts: { resultDelivered: true } });
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(-120) });
      const watch: CoordinatorWatch = {
        id: WatchId.make("watch_stopped"),
        label: "Check results",
        condition: "The import has finished",
        threadId: worker,
        createdAt: at(-300),
        dueAt: at(300),
        removedAt: null,
        firedAt: null,
      };
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({
        kind: "watch",
        id: watch.id,
        status: "active",
        threadId: worker,
        createdAt: watch.createdAt,
        updatedAt: watch.createdAt,
        body: watch,
      });
      yield* still({});
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "checks turning green fire once, and only for a pull request the grant lets it merge",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const rig = yield* Rig;
        const rules = yield* WakeRules;
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        const repository = "github.com/mayberuk/rucode";
        const commitA = "0123456789abcdef0123456789abcdef01234567";
        const commitB = "abcdef0123456789abcdef0123456789abcdef01";
        const commitC = "fedcba9876543210fedcba9876543210fedcba98";
        const pullRequest = (number: number, fields: Partial<CoordinatorPullRequest> = {}) =>
          ({
            number,
            repository,
            title: `Pull request #${number}`,
            url: `https://${repository}/pull/${number}`,
            state: "open",
            checks: "passing",
            ...fields,
          }) satisfies CoordinatorPullRequest;
        const setPullRequests = (
          pullRequests: ReadonlyArray<CoordinatorPullRequest>,
          threadId = worker,
          hold: CoordinatorThreadRecord["hold"] = null,
        ) =>
          Ref.update(rig.records, (records) =>
            new Map(records).set(
              threadId,
              record(threadId, {
                pullRequests: fact(pullRequests),
                hold,
              }),
            ),
          );
        const announce = (pr: CoordinatorPullRequest, threadId = worker) =>
          publish({
            kind: "pull-request-checks",
            threadId,
            number: pr.number,
            repository: pr.repository,
            checks: pr.checks,
          });
        const report = Effect.fnUntraced(function* (pr: CoordinatorPullRequest) {
          yield* setPullRequests([pr]);
          yield* announce(pr);
        });
        const line = (number: number, shortSha: string, time: string, repo = repository) =>
          `- Fix the sidebar: pull request #${number} in ${repo} passes its checks at ${shortSha} and the grant allows merging it [pull-request-green-in-grant; rucode-events at ${time}Z]`;
        const flush = Effect.fnUntraced(function* (expected: ReadonlyArray<string> = []) {
          const sentinelTime = DateTime.formatIso(yield* DateTime.now).slice(11, 16);
          yield* sentinel;
          const message = yield* nextMessage;
          assert.deepStrictEqual(linesOf(message.text), [...expected, SENTINEL_LINE(sentinelTime)]);
          assert.deepStrictEqual(yield* Queue.clear(rig.sent), []);
        });
        const startFresh = Effect.gen(function* () {
          const restarted = Context.get(yield* Layer.build(Layer.fresh(rulesLayer)), WakeRules);
          yield* restarted.start();
          return restarted;
        });
        const greenA = pullRequest(12, { headSha: commitA });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* rules.start();
            yield* report({ ...greenA, checks: "pending" });
            yield* announce(greenA);
            yield* flush();
            yield* setPullRequests([greenA]);
            yield* announce({ ...greenA, number: 13 });
            yield* announce({ ...greenA, repository: "github.com/elsewhere/repo" });
            yield* announce(greenA, stranger);
            yield* report(pullRequest(12));
            yield* flush();
            yield* report({ ...greenA, state: "closed" });
            yield* flush();
            yield* report(
              pullRequest(3, { repository: "github.com/elsewhere/repo", headSha: commitA }),
            );
            yield* flush();
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              ["github.com/elsewhere/repo", 3],
              ["github.com/elsewhere/repo", 3],
            ]);

            yield* report(greenA);
            yield* flush([line(12, "0123456789ab", "10:31")]);
            yield* report(greenA);
            yield* flush();
            // The event asks once, then the round does until the paper says it would merge.
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              [repository, 12],
              [repository, 12],
            ]);
          }),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* startFresh;
            yield* ticks(1);
            yield* flush();
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              [repository, 12],
              [repository, 12],
            ]);

            const greenB = pullRequest(12, { headSha: commitB });
            yield* Ref.set(rig.mergeAllowed, false);
            yield* report(greenB);
            yield* flush();
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              [repository, 12],
              [repository, 12],
            ]);
            yield* Ref.set(rig.mergeAllowed, true);
            yield* ticks(1);
            yield* flush([line(12, "abcdef012345", "10:33")]);

            const first = pullRequest(13, { headSha: commitA });
            const second = pullRequest(14, { headSha: commitB });
            yield* setPullRequests([pullRequest(16, { headSha: commitA }), first, second]);
            yield* ticks(1);
            yield* flush([line(13, "0123456789ab", "10:33"), line(14, "abcdef012345", "10:33")]);
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              [repository, 12],
              [repository, 16],
              [repository, 13],
              [repository, 16],
              [repository, 13],
            ]);

            const duplicate = { ...first, repository: "github.com/MayBeRuk/RuCode" };
            yield* setPullRequests([first, second]);
            yield* setPullRequests([duplicate], parent);
            yield* announce(duplicate, parent);
            yield* flush();
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), []);

            const paused = pullRequest(15, { headSha: commitB });
            yield* setPullRequests([paused], worker, {
              reason: "Review",
              until: at(600),
              setBy: "person",
            });
            yield* announce(paused);
            yield* flush();
            yield* setPullRequests([paused]);
            yield* ticks(1);
            yield* flush([line(15, "abcdef012345", "10:35")]);
            yield* Queue.clear(rig.mergeChecks);

            yield* restarted.snooze(person, "pull-request-green-in-grant", at(600));
            yield* report(pullRequest(12, { headSha: commitC }));
            yield* flush();
            yield* ticks(1);
            yield* flush();
            assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), [
              [repository, 12],
              ["github.com/MayBeRuk/RuCode", 13],
              ["github.com/MayBeRuk/RuCode", 13],
            ]);
          }),
        );

        yield* Ref.set(rig.threadStates, new Map([[worker, { ...quiet, snoozedUntil: at(900) }]]));
        yield* TestClock.setTime(START + 600_000);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startFresh;
            yield* ticks(1);
            yield* flush([line(12, "fedcba987654", "10:40")]);

            yield* report(pullRequest(15, { headSha: commitA, checks: "failing" }));
            yield* flush();
            yield* report(pullRequest(15, { headSha: commitC, state: "merged" }));
            yield* flush();

            yield* report(pullRequest(12, { headSha: commitA, repository: longMergeRepository }));
            yield* flush([
              line(12, "0123456789ab", "10:41", `${longMergeRepository.slice(0, 73)}…`),
            ]);
          }),
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("writes once per commit whether it would have merged a green pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const rig = yield* Rig;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const scheduler = yield* WakeScheduler;
      yield* scheduler.start();
      const repository = "github.com/mayberuk/rucode";
      const commitA = "0123456789abcdef0123456789abcdef01234567";
      const commitB = "abcdef0123456789abcdef0123456789abcdef01";
      const green = (
        number: number,
        headSha: string,
        fields: Partial<CoordinatorPullRequest> = {},
      ): CoordinatorPullRequest => ({
        number,
        repository,
        title: `Pull request #${number}`,
        url: `https://${repository}/pull/${number}`,
        state: "open",
        checks: "passing",
        headSha,
        ...fields,
      });
      const pause: CoordinatorThreadRecord["hold"] = {
        reason: "Review",
        until: at(3600),
        setBy: "person",
      };
      const holds = (
        threadId: ThreadId,
        pullRequests: ReadonlyArray<CoordinatorPullRequest>,
        hold: CoordinatorThreadRecord["hold"] = null,
      ) =>
        Ref.update(rig.records, (records) =>
          new Map(records).set(
            threadId,
            record(threadId, { pullRequests: fact(pullRequests), hold }),
          ),
        );
      const review = (number: number, commit: string, threadId = other) =>
        markReviewed(store, { repository, number, commit, reviewedBy: "Codex", threadId });
      const paper = Effect.map(store.listRecords({ kind: "merge-paper", limit: -1 }), (records) =>
        Object.fromEntries(
          records.map(({ id, createdAt, body }) => [
            id,
            {
              verdict: body.verdict,
              why: body.why,
              threadIds: body.threadIds,
              createdAt,
              at: body.at,
            },
          ]),
        ),
      );
      const idOf = (number: number, commit: string) => `${repository}#${number}@${commit}`;
      const merge = "green, allowed by the list and reviewed at this commit by Codex";
      const row = (
        verdict: "would-merge" | "would-not-merge",
        why: string,
        seconds: number,
        threadIds: ReadonlyArray<ThreadId> = [worker],
        firstSeconds = seconds,
      ) => ({ verdict, why, threadIds, createdAt: at(firstSeconds), at: at(seconds) });

      yield* holds(worker, [green(12, commitA)]);
      const written = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* WakeRules).start();
          yield* ticks(1);
          assert.deepStrictEqual(yield* paper, {
            [idOf(12, commitA)]: row("would-not-merge", "no review recorded", 0),
          });

          yield* review(12, commitA);
          yield* ticks(1);
          const merged = row("would-merge", merge, 60, [worker], 0);
          assert.deepStrictEqual(yield* paper, { [idOf(12, commitA)]: merged });

          yield* Queue.clear(rig.mergeChecks);
          yield* holds(worker, [green(12, commitA)], pause);
          yield* ticks(1);
          assert.deepStrictEqual(yield* paper, { [idOf(12, commitA)]: merged });
          // Told, and on paper as mergeable: nothing can change, so the list is not asked.
          assert.deepStrictEqual(yield* Queue.clear(rig.mergeChecks), []);

          yield* holds(worker, [green(12, commitB), green(13, commitA, { checks: "pending" })]);
          yield* review(13, commitA);
          yield* withdrawMark(store, { repository, number: 13 });
          yield* ticks(1);
          const followed = row("would-not-merge", "reviewed at 0123456789ab, not this one", 120);
          assert.deepStrictEqual(yield* paper, {
            [idOf(12, commitA)]: merged,
            [idOf(12, commitB)]: followed,
          });

          yield* holds(worker, [green(13, commitA)]);
          yield* ticks(1);
          const withdrawn = row("would-not-merge", "changes were requested after the review", 150);
          assert.deepStrictEqual(yield* paper, {
            [idOf(12, commitA)]: merged,
            [idOf(12, commitB)]: followed,
            [idOf(13, commitA)]: withdrawn,
          });

          yield* review(14, commitA, parent);
          yield* review(15, commitA);
          yield* review(13, commitB);
          yield* review(12, commitB);
          // 14 and 15 are each paused in one of their two chats, in either order of the records.
          yield* holds(parent, [green(14, commitA)], pause);
          yield* holds(worker, [
            green(14, commitA),
            green(3, commitA, { repository: "github.com/elsewhere/repo" }),
          ]);
          yield* ticks(1);
          // Only the paused chat watches 16; the other one holds it at the same commit.
          yield* review(16, commitA, parent);
          yield* holds(parent, [green(15, commitA), green(16, commitA, { checks: "unknown" })]);
          yield* holds(worker, [green(15, commitA), green(16, commitA)], pause);
          yield* ticks(1);
          yield* holds(parent, []);
          yield* holds(worker, [green(13, commitB, { draft: true })]);
          yield* ticks(1);
          assert.deepStrictEqual(
            (yield* paper)[idOf(13, commitB)],
            row("would-not-merge", "still a draft", 240),
          );
          yield* holds(worker, [green(13, commitB, { conflicting: true })]);
          yield* ticks(1);
          yield* holds(worker, [green(12, commitB)], pause);
          yield* ticks(1);
          const records = yield* paper;
          assert.deepStrictEqual(records, {
            [idOf(12, commitA)]: merged,
            [idOf(12, commitB)]: row("would-not-merge", "its chat is paused", 300, [worker], 120),
            [idOf(13, commitA)]: withdrawn,
            [idOf(14, commitA)]: row("would-merge", `${merge}, marked by its own chat`, 180, [
              parent,
              worker,
            ]),
            [idOf(15, commitA)]: row("would-merge", merge, 210, [parent, worker]),
            [idOf(16, commitA)]: row("would-merge", `${merge}, marked by its own chat`, 210, [
              parent,
              worker,
            ]),
            [idOf(13, commitB)]: row(
              "would-not-merge",
              "conflicts with its base",
              270,
              [worker],
              240,
            ),
          });
          return records;
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* holds(parent, [green(14, commitA)]);
          yield* holds(worker, [green(12, commitB)], pause);
          yield* holds(other, [
            green(13, commitB, { conflicting: true }),
            green(3, commitA, { repository: "github.com/elsewhere/repo" }),
          ]);
          yield* Queue.clear(rig.mergeChecks);
          const restarted = Context.get(yield* Layer.build(Layer.fresh(rulesLayer)), WakeRules);
          yield* restarted.start();
          yield* ticks(1);
          assert.deepStrictEqual(yield* paper, written);
          // One ask for each repository in each of the two rounds.
          assert.deepStrictEqual(
            (yield* Queue.clear(rig.mergeChecks)).map(([asked]) => asked).toSorted(),
            ["github.com/elsewhere/repo", "github.com/elsewhere/repo", repository, repository],
          );
        }),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a person acting on a call wakes now, and the coordinator raising one does not", () =>
    Effect.gen(function* () {
      const { rig, rules } = yield* begin;
      const callId = CoordinatorCallId.make("call_merge");
      yield* PubSub.publish(rig.calls, {
        kind: "decision-opened",
        callId,
        threadId: worker,
        question: "Merge #12?",
      });
      yield* PubSub.publish(rig.calls, { kind: "call-changed", callId });
      yield* PubSub.publish(rig.calls, {
        kind: "person-acted-on-call",
        callId,
        threadId: worker,
        action: "reverse",
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: the person asked to reverse call call_merge [person-acted-on-call; person at 10:30Z]",
      ]);
      assert.lengthOf((yield* firesOf(rules, "decision-opened")).firesToday, 1);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("dispatch runs", () => {
  it.effect("retries a due failure after the feed refresh stops being unknown", () =>
    Effect.gen(function* () {
      const { rig, rules } = yield* begin;
      yield* Ref.set(rig.recovery, "unknown");
      yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, { kind: "run-failed", run: run() });
      yield* ticks(18);
      assert.deepEqual((yield* firesOf(rules, "thread-failed")).firesToday, []);
      yield* Ref.set(rig.recovery, null);
      yield* ticks(1);
      assert.equal((yield* firesOf(rules, "thread-failed")).firesToday.length, 1);
      assert.include((yield* nextMessage).text, "thread-failed");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed wave waits ten minutes while silence still wakes immediately", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, { kind: "run-failed", run: run() });
      yield* ticks(17);
      assert.equal(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: dispatch part coord-core wave 5 failed (failed) [thread-failed; dispatch-feed at 10:29Z]",
      ]);
      yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, {
        kind: "run-silent",
        run: run({ part: "elsewhere", wave: 1, dir: "/work/none", silenceConfirmed: "gone" }),
      });
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- dispatch part elsewhere wave 1: dispatch part elsewhere wave 1 went silent; its process is gone [process-silent; dispatch-feed at 10:29Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each(["launch", "heartbeat"] as const)(
    "a later %s in the same wave cancels the failure",
    (kind) =>
      Effect.gen(function* () {
        const { rig, rules } = yield* begin;
        yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, { kind: "run-failed", run: run() });
        yield* ticks(6);
        yield* Ref.set(rig.recovery, kind);
        yield* ticks(13);
        assert.deepStrictEqual((yield* firesOf(rules, "thread-failed")).firesToday, []);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("waits three long heartbeat intervals and fires only once", () =>
    Effect.gen(function* () {
      const { rig, rules } = yield* begin;
      yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, {
        kind: "run-failed",
        run: run({ everySeconds: 300 }),
      });
      yield* ticks(27);
      assert.equal(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.include((yield* nextMessage).text, "thread-failed");
      yield* ticks(2);
      assert.lengthOf((yield* firesOf(rules, "thread-failed")).firesToday, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("restores only recent due failures and fires them once across restarts", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putDispatchRun({
        pid: 122,
        openedAt: at(-90030),
        view: run({ lastRowAt: at(-90000) }),
      });
      yield* store.putDispatchRun({ pid: 123, openedAt: at(-90), view: run() });
      yield* TestClock.setTime(START + 600_000);
      yield* (yield* WakeScheduler).start();
      const startRules = Effect.gen(function* () {
        yield* (yield* WakeRules).start();
        yield* ticks(1);
      }).pipe(Effect.scoped, Effect.provide(rulesLayer));
      yield* startRules;
      assert.equal(yield* Queue.size((yield* Rig).sent), 1);
      assert.include((yield* nextMessage).text, "thread-failed");
      assert.lengthOf(yield* store.listRecords({ kind: "rule-fire", limit: -1 }), 1);
      yield* startRules;
      assert.equal(yield* Queue.size((yield* Rig).sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  type OpenDecision = DispatchRunView["openDecisions"][number];
  const decision = (overrides: Partial<OpenDecision> = {}): OpenDecision => ({
    id: "d-7",
    kind: "scope",
    personOnly: null,
    needsPerson: true,
    dir: "/work/sidebar",
    raisedAt: at(0),
    ...overrides,
  });
  const gate = (
    seconds: number,
    outcome: "passed" | "failed" | "cancelled",
    failed: ReadonlyArray<string> = [],
    overrides: Partial<DispatchRunView> = {},
  ) =>
    run({
      run: `gate at ${seconds} ${overrides.initiative ?? ""} ${overrides.part ?? ""}`,
      part: "part-2",
      initiative: "csv-export",
      dir: "/work/main",
      threadId: worker,
      role: "gate",
      lastRowAt: at(seconds),
      outcome,
      gate: { outcome, revision: "abc", failed, reused: false },
      ...overrides,
    });
  const store = CoordinatorStore.CoordinatorStore;
  const put = (...views: ReadonlyArray<DispatchRunView>) =>
    Effect.flatMap(store, (service) =>
      Effect.forEach(
        views,
        (view) => service.putDispatchRun({ pid: 1, openedAt: view.lastRowAt, view }),
        { discard: true },
      ),
    );
  const setRecord = (threadId: ThreadId, overrides: Partial<CoordinatorThreadRecord>) =>
    Effect.flatMap(Rig, (rig) =>
      Ref.update(rig.records, (records) =>
        new Map(records).set(threadId, record(threadId, overrides)),
      ),
    );
  const setState = (threadId: ThreadId, state: Partial<ThreadState>) =>
    Effect.flatMap(Rig, (rig) =>
      Ref.update(rig.threadStates, (states) =>
        new Map(states).set(threadId, { ...quiet, ...state }),
      ),
    );
  const nextLines = Effect.map(nextMessage, ({ text }) => linesOf(text));

  it.effect("a decision that needs a person wakes its driver's coordinator within a minute", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      const elsewhere = decision({ dir: "/work/elsewhere" });
      yield* put(
        run({ run: "r-named", dir: "/work/main", threadId: parent, openDecisions: [elsewhere] }),
        run({
          run: "r-copy",
          dir: "/work/main",
          threadId: parent,
          lastRowAt: at(5),
          openDecisions: [elsewhere],
        }),
        run({
          run: "r-folder",
          openDecisions: [decision({ id: "d-8", needsPerson: false, personOnly: "secret" })],
        }),
        run({
          run: "r-released",
          part: "released",
          threadId: stranger,
          openDecisions: [decision({ id: "d-10" })],
        }),
        run({
          run: "r-unlinked",
          dir: "/work/none",
          threadId: stranger,
          openDecisions: [decision({ id: "d-9" })],
        }),
        run({
          run: "r-old",
          wave: 1,
          openDecisions: [
            decision({ id: "d-old", raisedAt: at(-86_401) }),
            { id: "d-undated", kind: "scope", personOnly: null, needsPerson: true },
          ],
        }),
      );
      yield* ticks(1);
      assert.deepStrictEqual((yield* nextLines).toSorted(), [
        "- Fix the sidebar: d-8: scope decision needs a person, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
        "- Ship the wake rules: d-7: scope decision needs a person, in /work/elsewhere [decision-opened; dispatch-feed at 10:30Z]",
      ]);
      yield* ticks(30);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      assert.deepStrictEqual(
        (yield* scheduler.lastWake)?.items.map(({ fact }) => fact.kind),
        ["person-decision", "person-decision"],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a run started by a driver's helper threads belongs to that driver", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* (yield* CoordinatorStore.CoordinatorStore).putLink({
        ...record(released).link,
        releasedAt: at(-60),
        workdir: null,
      });
      const named = (threadId: ThreadId, id: string) =>
        run({ run: `r-${id}`, part: id, threadId, openDecisions: [decision({ id })] });
      yield* put(
        named(child, "d-helper"),
        named(grandchild, "d-deeper"),
        named(released, "d-released"),
        named(releasedChild, "d-released-helper"),
        named(loopA, "d-loop"),
      );
      yield* ticks(1);
      assert.deepStrictEqual((yield* nextLines).toSorted(), [
        "- Ship the wake rules: d-deeper: scope decision needs a person, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
        "- Ship the wake rules: d-helper: scope decision needs a person, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
      ]);
      yield* ticks(30);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a notice whose wake could not be saved is sent on the next check, once", () =>
    Effect.gen(function* () {
      const { rig, rules } = yield* begin;
      const sql = yield* SqlClient.SqlClient;
      yield* put(run({ threadId: worker, openDecisions: [decision()] }));
      yield* sql`CREATE TRIGGER no_wakes BEFORE INSERT ON coordinator_records
        WHEN NEW.kind = 'wake' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      yield* ticks(1);
      assert.strictEqual((yield* firesOf(rules, "decision-opened")).lastFiredAt, null);

      yield* sql`DROP TRIGGER no_wakes`;
      yield* ticks(1);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: d-7: scope decision needs a person, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
      ]);
      yield* ticks(4);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a decision the driver may settle wakes once it is 10 minutes old, if still open", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const mine = (id: string) => decision({ id, needsPerson: false });
      const work = { run: "r-open", state: "open", outcome: null, threadId: worker } as const;
      yield* put(run({ ...work, openDecisions: [mine("d-quick"), mine("d-1"), mine("d-2")] }));
      yield* ticks(19);
      yield* put(run({ ...work, openDecisions: [mine("d-1"), mine("d-2")] }));
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: d-1: scope decision open 10 min, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
        "- Fix the sidebar: d-2: scope decision open 10 min, in /work/sidebar [decision-opened; dispatch-feed at 10:30Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("each new decision is named ahead of earlier ones, however long its folder is", () =>
    Effect.gen(function* () {
      yield* begin;
      const dir =
        "/home/dev/worktrees/rucode/coordinator-pace/.t3/scenarios/workspaces/w-hsHLfe/apps/pace-page";
      const shipChoice = "ship-choice-for-the-first-release-of-the-pace-page";
      const raise = (...ids: ReadonlyArray<string>) =>
        put(
          run({
            dir,
            threadId: worker,
            openDecisions: ids.map((id) => decision({ id, dir, kind: "waiver" })),
          }),
        );
      const source = "[decision-opened; dispatch-feed at 10:30Z]";
      yield* raise(shipChoice);
      yield* ticks(1);
      assert.lengthOf(yield* nextLines, 1);

      yield* raise(shipChoice, "pair-a", "pair-b");
      yield* ticks(1);
      const [first, second, ...others] = yield* nextLines;
      assert.deepStrictEqual(others, []);
      assert.strictEqual(
        first,
        `- Fix the sidebar: pair-a: waiver decision needs a person, in ${dir} ${source}`,
      );
      assert.match(
        second!,
        /^- Fix the sidebar: pair-b: waiver decision needs a person, in ….*w-hsHLfe\/apps\/pace-page; /,
      );
      assert.include(second, `/pace-page; 1 more still open: ${shipChoice} ${source}`);

      yield* raise(shipChoice, "pair-a", "pair-b", "pair-c");
      yield* ticks(1);
      const [last] = yield* nextLines;
      assert.include(last, "- Fix the sidebar: pair-c: waiver decision needs a person, in …");
      assert.include(last, `/w-hsHLfe/apps/pace-page; 3 more still open: ${shipChoice}, `);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a standstill joins the next wake after 30 minutes and once more after 2 hours", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* put(
        gate(-7200, "passed", [], { part: "part-1", outcome: "part-merged" }),
        gate(-5400, "failed", ["lint"], { initiative: "earlier-work" }),
        gate(0, "failed", ["coverage"]),
      );
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(0) });
      yield* ticks(59);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      yield* ticks(1);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* sentinel;
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: no run or gate for 30 min; last: gate failed (coverage) [idle-nothing-to-wait-on; dispatch-feed at 11:00Z]",
        SENTINEL_LINE("11:00"),
      ]);
      yield* ticks(178);
      yield* sentinel;
      assert.deepStrictEqual(yield* nextLines, [SENTINEL_LINE("12:29")]);
      yield* ticks(1);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: no run or gate for 2 h; last: gate failed (coverage) [idle-nothing-to-wait-on; dispatch-feed at 12:30Z]",
      ]);
      yield* ticks(400);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(6900) });
      for (const since of [at(18_000), at(18_600)]) {
        yield* publish({ kind: "thread-idle", threadId: worker, since });
        yield* sentinel;
        assert.deepStrictEqual(yield* nextLines, [
          `- Fix the sidebar: idle since ${since.slice(11, 16)}Z with no background work, no pause and its stage not done [idle-nothing-to-wait-on; rucode-events at 15:50Z]`,
          SENTINEL_LINE("15:50"),
        ]);
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a standstill names the decisions its initiative waits on", () =>
    Effect.gen(function* () {
      yield* begin;
      const open = [decision({ id: "D-4", raisedAt: at(-60) }), decision({ id: "D-5" })];
      yield* put(gate(0, "failed", ["coverage"], { openDecisions: open }));
      yield* ticks(1);
      yield* nextMessage;
      yield* ticks(60);
      yield* sentinel;
      assert.include(
        (yield* nextLines)[0],
        ": no run or gate for 30 min; last: gate failed (coverage); 2 decisions open 31 min: D-4, D-5 [",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  const done = (stageSource: "dispatch" | "status-tool") => ({
    stage: fact({ stage: "done" as const, step: null, stageSource }, "status-tool"),
  });
  it.effect.each([
    ["paused", setRecord(worker, { hold: { until: at(9000), reason: "CI", setBy: "person" } })],
    ["done", setRecord(worker, done("status-tool"))],
    ["settled", setState(worker, { settled: true })],
    [
      "no longer overseen",
      Effect.flatMap(Rig, ({ records }) =>
        Ref.update(records, (all) => new Map([...all].filter(([id]) => id !== worker))),
      ),
    ],
    [
      "unknown because the feed cannot be read",
      Effect.flatMap(Rig, ({ feedState }) => Ref.set(feedState, "failed")),
    ],
  ] as const)("nothing at all is reported for a driver that is %s", ([, arrange]) =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* arrange;
      yield* put(
        gate(-200, "failed", ["unit"]),
        gate(-100, "failed", ["unit"]),
        gate(0, "failed", ["unit"], { openDecisions: [decision()] }),
      );
      yield* ticks(130);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    ["in the middle of a turn", setState(worker, { turnRunning: true })],
    [
      "waiting for another driver's gate in the same initiative",
      put(gate(-60, "passed", [], { part: "part-3", threadId: parent, state: "open" })),
    ],
    [
      "running other work",
      put(gate(-60, "passed", [], { initiative: "other-work", state: "open", outcome: null })),
    ],
  ] as const)("no standstill is reported for a driver that is %s", ([, arrange]) =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* put(gate(0, "passed"));
      yield* arrange;
      yield* ticks(130);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a driver dispatch calls done after one part merged is still reported", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* setRecord(worker, done("dispatch"));
      yield* put(gate(-900, "passed", [], { part: "part-1", outcome: "part-merged" }));
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(-600) });
      yield* sentinel;
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: idle since 10:20Z with nothing running and every part started so far merged [idle-nothing-to-wait-on; rucode-events at 10:30Z]",
        SENTINEL_LINE(),
      ]);
      yield* ticks(300);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);

      yield* put(gate(9000, "failed", ["coverage"]));
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(9000) });
      yield* ticks(60);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: no run or gate for 30 min; last: gate failed (coverage) [idle-nothing-to-wait-on; dispatch-feed at 13:30Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an idle line says when a background command still runs", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* setState(worker, { commandRunning: true });
      const idle = publish({ kind: "thread-idle", threadId: worker, since: at(-600) });
      yield* idle;
      yield* sentinel;
      assert.strictEqual(
        (yield* nextLines)[0],
        "- Fix the sidebar: idle since 10:20Z with a background command still running, no pause and its stage not done [idle-nothing-to-wait-on; rucode-events at 10:30Z]",
      );
      yield* put(gate(-900, "passed", [], { part: "part-1", outcome: "part-merged" }));
      yield* setState(worker, { commandRunning: true, lastRunEndedAt: at(-300) });
      yield* idle;
      yield* sentinel;
      assert.strictEqual(
        (yield* nextLines)[0],
        "- Fix the sidebar: idle since 10:20Z with a background command still running and every part started so far merged [idle-nothing-to-wait-on; rucode-events at 10:30Z]",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a driver waiting on its own background task is reported once 2 hours pass", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* setState(worker, { backgroundTasks: true });
      yield* put(gate(0, "failed", ["coverage"]));
      yield* ticks(239);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      yield* sentinel;
      assert.include((yield* nextLines)[0], "Fix the sidebar: no run or gate for 2 h;");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a standstill counts from the end of the driver's last turn", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* put(gate(-7200, "passed"));
      yield* setState(worker, { lastRunEndedAt: at(-300) });
      yield* ticks(1);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      yield* setState(worker, { lastRunEndedAt: at(-300), backgroundTasks: true });
      yield* ticks(228);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.include((yield* nextLines)[0], "Fix the sidebar: no run or gate for 2 h;");
      yield* ticks(100);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a standstill is due for work a day old whose driver's turn just ended", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* put(gate(-85_200, "passed"));
      yield* setState(worker, { lastRunEndedAt: at(0) });
      yield* ticks(59);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      yield* sentinel;
      const lines = yield* nextLines;
      assert.include(
        lines[0],
        "Fix the sidebar: nobody has worked on this for at least 10 minutes",
      );
      assert.include(lines[1], "Fix the sidebar: no run or gate for 30 min;");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a driver still at a standstill when its turn or pause ends is reported then", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* put(gate(0, "passed"), gate(0, "passed", [], { initiative: "b", threadId: parent }));
      yield* setState(worker, { turnRunning: true });
      yield* setRecord(parent, { hold: { until: at(9015), reason: "CI", setBy: "person" } });
      yield* ticks(80);
      yield* setState(worker, {});
      yield* ticks(1);
      yield* sentinel;
      assert.include((yield* nextLines)[0], "Fix the sidebar: no run or gate for 40 min;");
      yield* setRecord(worker, done("status-tool"));
      yield* ticks(220);
      yield* sentinel;
      assert.include((yield* nextLines)[0], "Ship the wake rules: no run or gate for 2 h 30 min;");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("the second gate in a row to fail on the same check wakes once for that streak", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const reused = gate(-90, "failed", ["unit"]);
      yield* put(
        gate(-400, "failed", ["lint"]),
        gate(-300, "failed", ["unit"]),
        gate(-200, "cancelled"),
        gate(-150, "failed", ["unit"], { part: "part-3" }),
        { ...reused, gate: { ...reused.gate!, reused: true } },
      );
      yield* ticks(1);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* put(gate(20, "failed", ["precheck", "unit"]));
      yield* ticks(1);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: gate failed 2 times in a row on unit in part-2 [thread-failed; dispatch-feed at 10:30Z]",
      ]);
      yield* put(gate(60, "failed", ["unit"]));
      yield* ticks(2);
      yield* put(gate(120, "passed"), gate(130, "failed", ["unit"]));
      yield* ticks(3);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* put(gate(200, "failed", ["unit"]));
      yield* ticks(2);
      assert.include((yield* nextLines)[0], "gate failed 2 times in a row on unit in part-2");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("parts that reach a second failed check together are all named", () =>
    Effect.gen(function* () {
      yield* begin;
      for (const [part, check, seconds] of [
        ["part-2", "unit", -2],
        ["part-3", "lint", -1],
      ] as const) {
        const failed = (ago: number) => gate(seconds - ago, "failed", [check], { part });
        yield* put(failed(20), failed(10), failed(0));
      }
      yield* ticks(1);
      assert.deepStrictEqual(yield* nextLines, [
        "- Fix the sidebar: gate failed 3 times in a row on lint in part-3 [thread-failed; dispatch-feed at 10:29Z]",
        "- Fix the sidebar: gate failed 3 times in a row on unit in part-2 [thread-failed; dispatch-feed at 10:29Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "uses the live turn end for ten minutes without work even without a status report",
    () =>
      Effect.gen(function* () {
        const { scheduler } = yield* begin;
        yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
        yield* setState(worker, { lastRunEndedAt: at(-540) });
        yield* setState(parent, { lastRunEndedAt: at(-900), backgroundTasks: true });
        yield* setState(other, { lastRunEndedAt: at(-900), turnRunning: true });
        yield* ticks(1);
        assert.isEmpty(yield* scheduler.pending);
        yield* ticks(2);
        assert.deepStrictEqual(
          (yield* scheduler.pending).map((item) => [item.threadId, item.fact.text, item.count]),
          [[worker, "nobody has worked on this for at least 10 minutes", 1]],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  const resultWatch: CoordinatorWatch = {
    id: WatchId.make("watch_results"),
    label: "Check results",
    condition: "The import has finished",
    threadId: worker,
    createdAt: at(-300),
    dueAt: at(300),
    removedAt: null,
    firedAt: null,
  };

  const saveWatch = (watch: CoordinatorWatch) =>
    Effect.flatMap(store, (service) =>
      service.putRecord({
        kind: "watch",
        id: watch.id,
        status: watch.firedAt === null ? "active" : "fired",
        threadId: watch.threadId,
        createdAt: watch.createdAt,
        updatedAt: watch.firedAt ?? watch.createdAt,
        body: watch,
      }),
    );

  it.effect("counts idle time from a watch's due time even after it fires", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* setState(worker, { lastRunEndedAt: at(-900) });
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      yield* saveWatch(resultWatch);
      yield* saveWatch({
        ...resultWatch,
        id: WatchId.make("watch_far_results"),
        createdAt: at(-2 * 3600),
        dueAt: at(5 * 3600),
      });
      const idleFires = firesOf(rules, "idle-nothing-to-wait-on");
      yield* ticks(10);
      assert.isEmpty((yield* idleFires).firesToday);

      yield* saveWatch({ ...resultWatch, firedAt: resultWatch.dueAt });
      yield* ticks(19);
      assert.isEmpty((yield* idleFires).firesToday);
      yield* ticks(1);
      assert.lengthOf((yield* idleFires).firesToday, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  const leftIdle = (threadId: ThreadId, endedAt: string) =>
    Effect.andThen(
      setState(threadId, { lastRunEndedAt: endedAt }),
      setRecord(threadId, { status: fact(null), lastHeardAt: at(-900) }),
    );
  /** Every idle line not yet looked at, flushed by one urgent fire. */
  const idleSaid = Effect.gen(function* () {
    const rig = yield* Rig;
    yield* Queue.clear(rig.urgent);
    yield* sentinel;
    yield* Queue.take(rig.urgent);
    yield* TestClock.adjust("15 seconds");
    return (yield* Queue.clear(rig.sent))
      .flatMap(({ text }) => linesOf(text))
      .filter((line) => line.includes("[idle-nothing-to-wait-on;"));
  });

  it.effect.each(["the end of its turn", "the clock check"] as const)(
    "tells an idle chat once, noticed first by %s, until another run ends",
    (first) =>
      Effect.gen(function* () {
        yield* begin;
        const turnEnded = (since: string) =>
          publish({ kind: "thread-idle", threadId: worker, since });
        yield* leftIdle(worker, at(-900));
        if (first === "the clock check") yield* ticks(1);
        yield* turnEnded(at(-900));
        yield* ticks(3);
        assert.lengthOf(yield* idleSaid, 1);
        yield* ticks(3);
        assert.isEmpty(yield* idleSaid);

        yield* leftIdle(worker, at(100));
        yield* ticks(30);
        assert.lengthOf(yield* idleSaid, 1);
        yield* turnEnded(at(100));
        yield* ticks(3);
        assert.isEmpty(yield* idleSaid);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a watch set on a chat already called idle does not repeat the alert", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* leftIdle(worker, at(-900));
      yield* ticks(1);
      assert.lengthOf(yield* idleSaid, 1);
      yield* saveWatch({ ...resultWatch, createdAt: at(30), dueAt: at(300) });
      yield* ticks(40);
      assert.isEmpty(yield* idleSaid);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an alert the previous version remembered is not repeated after the update", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* (yield* store).putFact({
        threadId: worker,
        factKey: "budgetSaid",
        value: [JSON.stringify([coordinator, worker, at(-3600), "nobody"])],
        source: "coordinator",
        observedAt: at(-600),
        budgetSeconds: null,
      });
      yield* leftIdle(worker, at(-900));
      yield* ticks(3);
      assert.isEmpty(yield* idleSaid);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a restart does not repeat an idle alert", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* (yield* WakeScheduler).start();
      const rulesRun = <A, E, R>(body: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          yield* (yield* WakeRules).start();
          return yield* body;
        }).pipe(Effect.scoped, Effect.provide(rulesLayer));
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      const before = yield* rulesRun(
        Effect.gen(function* () {
          yield* setState(worker, { lastRunEndedAt: at(-900) });
          yield* publish({ kind: "thread-idle", threadId: worker, since: at(-900) });
          return yield* idleSaid;
        }),
      );
      assert.lengthOf(before, 1);
      assert.isEmpty(yield* rulesRun(Effect.andThen(ticks(3), idleSaid)));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an idle alert met while snoozed still wakes once the snooze ends", () =>
    Effect.gen(function* () {
      const { rules, scheduler } = yield* begin;
      yield* rules.snooze(person, "idle-nothing-to-wait-on", at(60));
      yield* leftIdle(worker, at(-900));
      yield* ticks(1);
      assert.isEmpty(yield* scheduler.pending);
      yield* ticks(3);
      assert.deepStrictEqual(
        (yield* scheduler.pending).map((item) => item.threadId),
        [worker],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a standstill met while its rule is snoozed is recorded once", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      yield* rules.snooze(person, "idle-nothing-to-wait-on", at(7200));
      yield* put(gate(0, "failed", ["coverage"]));
      yield* publish({ kind: "thread-idle", threadId: worker, since: at(0) });
      yield* ticks(61);
      const { lastFiredAt } = yield* firesOf(rules, "idle-nothing-to-wait-on");
      assert.isNotNull(lastFiredAt);
      yield* ticks(20);
      assert.strictEqual(
        (yield* firesOf(rules, "idle-nothing-to-wait-on")).lastFiredAt,
        lastFiredAt,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a snoozed chat is not reported as left idle until its snooze ends", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const standstill = Effect.map(rules.budgetWatch, ({ drivers }) =>
        (drivers ?? []).map(({ kind, subjectId }) => [kind, subjectId]),
      );
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      yield* setState(worker, { lastRunEndedAt: at(-900), snoozedUntil: at(60) });
      yield* ticks(1);
      assert.deepStrictEqual(yield* standstill, []);
      assert.isEmpty(yield* idleSaid);
      yield* ticks(3);
      assert.deepStrictEqual(yield* standstill, [["nobody", worker]]);
      assert.lengthOf(yield* idleSaid, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a waiting alert that nobody works on a chat is dropped once it is snoozed", () =>
    Effect.gen(function* () {
      const { scheduler } = yield* begin;
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      yield* setState(worker, { lastRunEndedAt: at(-900) });
      yield* ticks(1);
      assert.deepStrictEqual(
        (yield* scheduler.pending).map((item) => item.fact.text),
        ["nobody has worked on this for at least 10 minutes"],
      );

      yield* setState(worker, { lastRunEndedAt: at(-900), snoozedUntil: at(3600) });
      assert.isEmpty(yield* scheduler.pending);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);

      yield* ticks(130);
      assert.lengthOf(yield* idleSaid, 1);
      yield* ticks(30);
      assert.isEmpty(yield* idleSaid);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an end-of-turn idle alert dropped by a snooze is said again, once", () =>
    Effect.gen(function* () {
      yield* begin;
      const turnEnded = publish({ kind: "thread-idle", threadId: worker, since: at(-900) });
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      yield* setState(worker, { lastRunEndedAt: at(-900) });
      yield* turnEnded;
      yield* setState(worker, { lastRunEndedAt: at(-900), snoozedUntil: at(3600) });
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE()]);

      yield* setState(worker, { lastRunEndedAt: at(-900) });
      yield* turnEnded;
      const again = yield* idleSaid;
      assert.lengthOf(again, 1);
      assert.include(again[0]!, "idle since");
      yield* turnEnded;
      yield* ticks(30);
      assert.isEmpty(yield* idleSaid);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an unreadable watch leaves idle and spending alerts active", () =>
    Effect.gen(function* () {
      const { rules } = yield* begin;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO coordinator_records (kind, id, status, thread_id, created_at, updated_at, body_json)
        VALUES ('watch', 'watch_bad', 'fired', ${worker}, ${at(-300)}, ${at(0)}, '{}')
      `;
      yield* setRecord(worker, { status: fact(null), lastHeardAt: at(-900) });
      yield* setState(worker, { lastRunEndedAt: at(-900) });
      yield* setState(parent, { lastRunEndedAt: at(-900) });
      yield* setRecord(parent, {
        status: fact(null),
        lastHeardAt: at(-900),
        budget: {
          highMinutes: 10,
          activeMinutes: 11,
          highUsd: null,
          spentUsd: 0,
          finishedShare: 0,
        },
      });

      yield* saveWatch({
        ...resultWatch,
        threadId: parent,
        dueAt: at(0),
        firedAt: at(0),
      });

      yield* ticks(1);
      assert.deepStrictEqual(
        (yield* firesOf(rules, "idle-nothing-to-wait-on")).firesToday.map(
          ({ threadId }) => threadId,
        ),
        [worker],
      );
      assert.deepStrictEqual(
        (yield* firesOf(rules, "thread-spend")).firesToday.map(({ threadId }) => threadId),
        [parent],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a spend wake does not silence a snoozed unmerged wake", () =>
    Effect.gen(function* () {
      const { rules, scheduler } = yield* begin;
      yield* rules.snooze(person, "idle-nothing-to-wait-on", at(55));
      yield* setRecord(worker, {
        stage: {
          ...fact({
            stage: "ready-to-merge" as const,
            step: null,
            stageSource: "dispatch" as const,
          }),
          observedAt: at(-1800),
        },
        budget: {
          highMinutes: 10,
          activeMinutes: 11,
          highUsd: null,
          spentUsd: 0,
          finishedShare: 0,
        },
      });
      yield* ticks(1);
      assert.deepStrictEqual(
        (yield* scheduler.pending).map((item) => item.fact.text),
        ["over plan by 1 min"],
      );
      yield* ticks(2);
      assert.deepStrictEqual(
        (yield* scheduler.pending).map((item) => item.fact.text),
        ["over plan by 1 min", "ready to merge for at least 30 minutes and still unmerged"],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("skips the spending comparison when a driver has no known parts", () =>
    Effect.gen(function* () {
      const { scheduler } = yield* begin;
      const budget = {
        highMinutes: null,
        activeMinutes: 0,
        highUsd: 10,
        spentUsd: 5,
        finishedShare: 0,
      };
      yield* setRecord(parent, { budget });
      yield* ticks(1);
      assert.isEmpty(yield* scheduler.pending);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "batches both plan conditions, remembers them across restart and re-arms each separately",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        const budget = {
          highMinutes: 30,
          activeMinutes: 35,
          highUsd: 20,
          spentUsd: 10,
          finishedShare: 0.25,
        };
        const observe = Effect.gen(function* () {
          yield* (yield* WakeRules).start();
          yield* ticks(2);
          const items = yield* scheduler.pending;
          if (items.length > 0) {
            yield* sentinel;
            yield* nextLines;
          }
          return items.map((item) => item.fact.text);
        }).pipe(Effect.scoped, Effect.provide(rulesLayer));
        yield* setRecord(worker, { budget });
        assert.deepStrictEqual(yield* observe, [
          "over plan by 5 min",
          "50% of budget spent with 25% of parts finished ($10.00 spent since the chat began)",
        ]);
        assert.deepStrictEqual(yield* observe, []);
        yield* setRecord(worker, { budget: { ...budget, highMinutes: 45 } });
        assert.deepStrictEqual(yield* observe, []);
        yield* setRecord(worker, { budget: { ...budget, activeMinutes: 40 } });
        assert.deepStrictEqual(yield* observe, ["over plan by 10 min"]);
        yield* setRecord(worker, { budget: { ...budget, finishedShare: 0.5 } });
        assert.deepStrictEqual(yield* observe, []);
        yield* setRecord(worker, { budget });
        assert.deepStrictEqual(yield* observe, [
          "50% of budget spent with 25% of parts finished ($10.00 spent since the chat began)",
        ]);
        // Told it was over on time; going over on money is told as well.
        yield* setRecord(worker, { budget: { ...budget, spentUsd: 25 } });
        assert.deepStrictEqual(yield* observe, [
          "over plan by 5 min and $5.00 ($25.00 spent since the chat began)",
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  const stopped = put(
    gate(-3000, "failed", ["unit"]),
    gate(-2700, "failed", ["unit"]),
    gate(-2400, "failed", ["unit"], { openDecisions: [decision({ raisedAt: at(-2300) })] }),
  );

  it.effect("a restart repeats nothing, and a new coordinator hears once what is still open", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* stopped;
      yield* (yield* WakeScheduler).start();
      const { sent } = yield* Rig;
      const startRules = Effect.gen(function* () {
        yield* (yield* WakeRules).start();
        yield* ticks(2);
        return (yield* Queue.clear(sent)).flatMap(({ text }) =>
          linesOf(text).map((line) => line.split(": ")[1]!.slice(0, 11)),
        );
      }).pipe(Effect.scoped, Effect.provide(rulesLayer));
      const all = ["d-7", "gate failed", "no run or g"];
      assert.deepStrictEqual((yield* startRules).toSorted(), all);
      assert.deepStrictEqual(yield* startRules, []);
      yield* setRecord(worker, {
        link: { ...record(worker).link, overseerThreadId: ThreadId.make("thread:successor") },
      });
      assert.deepStrictEqual((yield* startRules).toSorted(), all);
      assert.deepStrictEqual(yield* startRules, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rows written while the server was down are read before anything is judged", () =>
    Effect.gen(function* () {
      const rig = yield* Rig;
      const service = yield* store;
      yield* stopped;
      const resumed = put(
        gate(-2400, "failed", ["unit"]),
        gate(-600, "passed"),
        gate(-60, "passed", [], { state: "open", outcome: null, gate: null }),
      ).pipe(Effect.provideService(store, service), Effect.orDie);
      yield* Ref.set(rig.onRefresh, resumed);
      const { scheduler } = yield* begin;
      yield* ticks(4);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("the first start after an upgrade announces nothing that ended a day ago", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      const day = 86_400;
      yield* put(
        gate(-day - 600, "failed", ["unit"]),
        gate(-day - 300, "failed", ["unit"]),
        gate(-day - 60, "failed", ["unit"], {
          openDecisions: [{ id: "d-7", kind: "scope", personOnly: null, needsPerson: true }],
        }),
      );
      yield* ticks(2);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );
});

it.effect("an answer in dispatch supersedes the linked card, also one read before the rules", () =>
  Effect.gen(function* () {
    const rig = yield* Rig;
    const card = (id: string, dispatchDecision: CoordinatorCall["dispatchDecision"]) => ({
      id: CoordinatorCallId.make(id),
      createdAt: at(0),
      threadId: worker,
      class: "direction" as const,
      status: "waits-for-you" as const,
      question: "Merge now?",
      options: [],
      recommended: "merge",
      chosen: null,
      why: [],
      rejected: [],
      reverse: { reversible: true, how: "Revert it.", cost: "None", undoEstimate: "1 min" },
      evidence: [],
      evidenceNote: "none" as const,
      grantEntryId: null,
      outsideGrant: true,
      comparison: null,
      actedAt: null,
      reviewedAt: null,
      previousStatus: null,
      askWhy: [],
      dispatchDecision,
      helperThreadId: null,
    });
    yield* Ref.set(rig.openCalls, [
      card("call_answered", { dir: "/work/sidebar", id: "d-1" }),
      card("call_reused-id", { dir: "/work/sidebar", id: "d-2" }),
      card("call_open", { dir: "/work/sidebar", id: "d-3" }),
      card("call_unlinked", null),
    ]);
    const answer = (id: string, seconds: number) => ({
      id,
      kind: "merge",
      state: "answered" as const,
      chosenBy: "person",
      chosenVia: null,
      at: at(seconds),
    });
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putDispatchRun({
      pid: 1,
      openedAt: at(-90),
      view: run({
        run: "r-elsewhere",
        dir: "/work/elsewhere",
        resolvedDecisions: [{ ...answer("d-1", 5), dir: "/work/sidebar" }, answer("d-3", 5)],
      }),
    });
    yield* store.putDispatchRun({
      pid: 2,
      openedAt: at(-90),
      view: run({ resolvedDecisions: [answer("d-2", -5)] }),
    });
    yield* begin;
    yield* PubSub.publish<DispatchFeedChange>(rig.dispatch, {
      kind: "decision-resolved",
      dir: "/work/sidebar",
      decisionId: "d-3",
      choice: "wait",
    });
    assert.deepStrictEqual(
      yield* Effect.all([Queue.take(rig.superseded), Queue.take(rig.superseded)]),
      [
        ["/work/sidebar", "d-1", null],
        ["/work/sidebar", "d-3", "wait"],
      ],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "batches each message once, including held messages, regardless of effect overrides",
  () =>
    Effect.gen(function* () {
      const { rules, scheduler, rig } = yield* begin;
      yield* Layer.build(Gate.layerInstall);
      const gate = yield* Gate.AgentMessageGate;
      const send = (text: string) =>
        gate.batch({
          threadId: coordinator,
          messageId: MessageId.make(`message:${text}`),
          createdBy: "agent",
          linked: false,
          mode: "auto",
          senderCoordinates: false,
          startsNewTurn: false,
          selfRefresh: false,
          senderThreadId: worker,
          senderTitle: "Fix the sidebar",
          environmentLabel: "local",
          text,
        });
      assert.isString(yield* send("batch"));
      assert.deepEqual(
        (yield* scheduler.pending).map((item) => item.message?.text),
        ["batch"],
      );
      yield* rules.setEffect(person, "agent-message", "now");
      assert.isString(yield* send("now"));
      assert.equal(yield* scheduler.nextBatchAt, at(2940));
      yield* sentinel;
      const wake = yield* nextMessage;
      assert.include(wake.text, "\nbatch");
      assert.include(wake.text, "\nnow");
      yield* TestClock.adjust(0);
      yield* rules.snooze(person, "agent-message", at(3600));
      assert.isString(yield* send("snoozed"));
      assert.isString(yield* send("snoozed"));
      assert.equal(yield* scheduler.nextBatchAt, at(3600));
      yield* TestClock.adjust("49 minutes");
      assert.equal(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("11 minutes");
      assert.include((yield* nextMessage).text, "\nsnoozed");
      yield* TestClock.adjust(0);
      yield* Ref.set(rig.window, {
        windowSeconds: 300,
        lastModelCallAt: at(3600),
        lapsesAt: at(3900),
      });
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({
        kind: "rule-state",
        id: "agent-message",
        status: null,
        threadId: null,
        createdAt: at(-3600),
        updatedAt: at(-3600),
        body: {
          id: "agent-message",
          effect: "panel",
          defaultEffect: "batch",
          snoozedUntil: null,
          lastFiredAt: null,
        },
      });
      yield* rules.setEffect(person, "agent-message", "panel");
      assert.isString(yield* send("panel"));
      assert.isString(yield* send("panel"));
      assert.equal(yield* scheduler.nextBatchAt, at(3870));
      yield* rules.setEffect(person, "agent-message", "now");
      const hold = { until: at(7200), reason: "review", setBy: "person" } as const;
      yield* Ref.update(rig.records, (records) =>
        new Map(records).set(worker, record(worker, { hold })),
      );
      assert.isString(yield* send("held"));
      assert.isString(yield* send("held"));
      assert.deepEqual(
        (yield* scheduler.pending).map((item) => item.message?.text),
        ["panel", "held"],
      );
      assert.equal(yield* scheduler.nextBatchAt, at(3870));
      yield* TestClock.adjust("270 seconds");
      const batch = yield* nextMessage;
      assert.include(batch.text, "\npanel");
      assert.include(batch.text, "\nheld");
      yield* TestClock.adjust(0);
      assert.deepEqual(yield* scheduler.pending, []);
      assert.lengthOf((yield* firesOf(rules, "agent-message")).firesToday, 5);
      const store = yield* CoordinatorStore.CoordinatorStore;
      const fires = yield* store.listRecords({ kind: "rule-fire", limit: -1 });
      assert.deepEqual(
        fires
          .filter((fire) => fire.body.ruleId === "agent-message")
          .map((fire) => fire.status)
          .toSorted(),
        ["batch", "batch", "batch", "held", "snoozed"],
      );
    }).pipe(
      Effect.provideService(Gate.AgentMessageGate, {
        batch: () => Effect.succeed(null),
        coordinates: () => Effect.succeed(false),
      }),
      Effect.provide(testLayer),
    ),
);

describe("the machine view", () => {
  it.effect(
    "a test job fires test-run-under-share only after a full 10 minutes under a quarter share",
    () =>
      Effect.gen(function* () {
        const { rig, scheduler } = yield* begin;
        yield* Ref.set(
          rig.machine,
          host({
            jobs: [
              job(),
              job({
                id: "job-gate",
                label: "full gate",
                kind: "gate",
                threadId: worker,
                shareUsed: 0.1,
              }),
            ],
          }),
        );
        yield* ticks(20);
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:40")]);
        yield* ticks(1);
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
          "- quick tests: test job quick tests used 20% of its 4-CPU share for 10 min [test-run-under-share; referee at 10:40Z]",
          "- Fix the sidebar: gate job full gate used 10% of its 4-CPU share for 10 min [test-run-under-share; referee at 10:40Z]",
          SENTINEL_LINE("10:40"),
        ]);
        assert.strictEqual((yield* scheduler.lastWake)!.items[0]!.observedAt, at(630));

        yield* ticks(10);
        yield* sentinel;
        assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:46")]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("one sample at or above a quarter share starts the 10 minutes again", () =>
    Effect.gen(function* () {
      const { rig, scheduler } = yield* begin;
      yield* Ref.set(rig.machine, host({ jobs: [job()] }));
      yield* ticks(9);
      yield* Ref.set(rig.machine, host({ jobs: [job({ shareUsed: 0.25 })] }));
      yield* ticks(1);
      yield* Ref.set(rig.machine, host({ jobs: [job()] }));
      yield* ticks(20);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:45")]);
      yield* ticks(1);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- quick tests: test job quick tests used 20% of its 4-CPU share for 10 min [test-run-under-share; referee at 10:45Z]",
        SENTINEL_LINE("10:45"),
      ]);
      assert.strictEqual((yield* scheduler.lastWake)!.items[0]!.observedAt, at(930));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a build job, a job at exactly a quarter and a job with no reading never fire", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.set(
        rig.machine,
        host({
          jobs: [
            job({ id: "job-build", kind: "build", shareUsed: 0.05 }),
            job({ id: "job-quarter", shareUsed: 0.25 }),
            job({ id: "job-unknown", shareUsed: null }),
          ],
        }),
      );
      yield* ticks(22);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:41")]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("load above the core count wakes now only after 2 minutes, naming the top jobs", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.set(
        rig.machine,
        host({
          load1: 9,
          jobs: [
            job({ id: "a", label: "lint", use: { cpus: 0.5, memoryBytes: null } }),
            job({
              id: "b",
              label: "build",
              kind: "build",
              requestedByCoordinator: true,
              use: { cpus: 3, memoryBytes: null },
            }),
            job({ id: "c", label: "tests", use: { cpus: 2, memoryBytes: null } }),
            job({ id: "d", label: "docs", use: { cpus: 0.1, memoryBytes: null } }),
          ],
        }),
      );
      yield* ticks(4);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- host: load 9 on 8 cores for 2 min; top jobs: build (requested by you), tests, lint [machine-overloaded; referee at 10:32Z]",
      ]);
      yield* ticks(4);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:34")]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("load that dips and returns stays quiet for an hour unless it is clearly higher", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const burst = Effect.fnUntraced(function* (load1: number, overrides: Partial<HostView> = {}) {
        yield* Ref.set(rig.machine, host({ load1, ...overrides }));
        yield* ticks(5);
        yield* Ref.set(rig.machine, host());
        yield* ticks(1);
        const lines: Array<string> = [];
        while ((yield* Queue.size(rig.sent)) > 0) {
          lines.push(linesOf((yield* nextMessage).text)[0]!.split(" [")[0]!);
        }
        return lines;
      });
      const short = { memory: { totalBytes: 100, usedBytes: 95, agentsBytes: null } };
      assert.deepStrictEqual(yield* burst(12), ["- host: load 12 on 8 cores for 2 min"]);
      assert.deepStrictEqual(yield* burst(14), []);
      assert.deepStrictEqual(yield* burst(10), [
        "- host: overloaded 3 times in an hour, hold new parallel work until it clears; load 10 on 8 cores for 2 min",
      ]);
      assert.deepStrictEqual(yield* burst(12), []);
      assert.deepStrictEqual(yield* burst(13), ["- host: load 13 on 8 cores for 2 min"]);
      assert.deepStrictEqual(yield* burst(9, short), ["- host: memory 95% used"]);
      yield* ticks(120);
      assert.deepStrictEqual(yield* burst(9), ["- host: load 9 on 8 cores for 2 min"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an overload held back as already known wakes once it gets worse", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const reading = Effect.fnUntraced(function* (overrides: Partial<HostView>, count: number) {
        yield* Ref.set(rig.machine, host(overrides));
        yield* ticks(count);
        const lines: Array<string> = [];
        while ((yield* Queue.size(rig.sent)) > 0) {
          lines.push(linesOf((yield* nextMessage).text)[0]!.split(" [")[0]!);
        }
        return lines;
      });
      const memory = { totalBytes: 100, usedBytes: 99, agentsBytes: null };
      assert.deepStrictEqual(yield* reading({ load1: 12 }, 6), [
        "- host: load 12 on 8 cores for 2 min",
      ]);
      yield* reading({}, 1);
      assert.deepStrictEqual(yield* reading({ load1: 12 }, 6), []);
      assert.deepStrictEqual(yield* reading({ load1: 40 }, 3), [
        "- host: load 40 on 8 cores for 2 min",
      ]);
      yield* reading({}, 130);
      assert.deepStrictEqual(yield* reading({ load1: 12 }, 6), [
        "- host: load 12 on 8 cores for 2 min",
      ]);
      yield* reading({}, 1);
      assert.deepStrictEqual(yield* reading({ load1: 12 }, 6), []);
      assert.deepStrictEqual(yield* reading({ load1: 12, memory }, 3), [
        "- host: load 12 on 8 cores for 2 min, memory 99% used",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("overload that lasts or keeps coming back asks to hold new work, once an hour", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const busy = host({ memory: { totalBytes: 100, usedBytes: 95, agentsBytes: null } });
      const burst = Effect.gen(function* () {
        yield* Ref.set(rig.machine, busy);
        yield* ticks(1);
        yield* Ref.set(rig.machine, host());
        yield* ticks(1);
        return linesOf((yield* nextMessage).text)[0]!.split(" [")[0];
      });
      assert.strictEqual(yield* burst, "- host: memory 95% used");
      assert.strictEqual(yield* burst, "- host: memory 95% used");
      assert.strictEqual(
        yield* burst,
        "- host: overloaded 3 times in an hour, hold new parallel work until it clears; memory 95% used",
      );
      assert.strictEqual(yield* burst, "- host: memory 95% used");

      yield* ticks(130);
      yield* Ref.set(rig.machine, busy);
      yield* ticks(1);
      assert.strictEqual(
        linesOf((yield* nextMessage).text)[0]!.split(" [")[0],
        "- host: memory 95% used",
      );
      yield* ticks(29);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.strictEqual(
        linesOf((yield* nextMessage).text)[0]!.split(" [")[0],
        "- host: overloaded for 15 min, hold new parallel work until it clears; memory 95% used",
      );
      yield* ticks(100);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("memory above 90% or disk above 95% wakes now; exactly at the limits does not", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.set(
        rig.machine,
        host({
          memory: { totalBytes: 100, usedBytes: 90, agentsBytes: null },
          disk: { usedFraction: 0.95 },
        }),
      );
      yield* ticks(1);
      yield* Ref.set(
        rig.machine,
        host({
          memory: { totalBytes: 100, usedBytes: 91, agentsBytes: null },
          disk: { usedFraction: 0.96 },
        }),
      );
      yield* ticks(1);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- host: memory 91% used, disk 96% used [machine-overloaded; referee at 10:31Z]",
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("clock-driven rules", () => {
  const gateWatch: CoordinatorWatch = {
    id: WatchId.make("watch_gate"),
    label: "Gate result",
    condition: "the gate has settled",
    dueAt: at(90),
    threadId: worker,
    createdAt: at(-60),
    removedAt: null,
    firedAt: null,
  };

  it.effect("a due watch wakes at its due time, once, with the next batch far off", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const removed = { ...gateWatch, id: WatchId.make("watch_removed"), removedAt: at(-1) };
      yield* Ref.set(rig.watches, [gateWatch, removed]);
      yield* ticks(2);
      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("16 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 1);
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: Gate result: the gate has settled [watch-due; coordinator at 10:31Z]",
      ]);
      yield* ticks(10);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      assert.deepStrictEqual(
        (yield* Ref.get(rig.watches)).map((entry) => entry.firedAt),
        [at(9999), null],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    { defaultEffect: "batch", wakes: 1 },
    { defaultEffect: "now", wakes: 1 },
  ] as const)(
    "a watch due while the server was down, stored as batch over a default of $defaultEffect, wakes $wakes times",
    ({ defaultEffect, wakes }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const store = yield* CoordinatorStore.CoordinatorStore;
        yield* store.putRecord({
          kind: "rule-state",
          id: "watch-due",
          status: null,
          threadId: null,
          createdAt: at(-3600),
          updatedAt: at(-3600),
          body: {
            id: "watch-due",
            effect: "batch",
            defaultEffect,
            snoozedUntil: null,
            lastFiredAt: at(-3600),
          },
        });
        const { sent, watches } = yield* Rig;
        yield* Ref.set(watches, [{ ...gateWatch, dueAt: at(-300) }]);
        yield* begin;
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(yield* Queue.size(sent), wakes);
        const saved = Option.getOrThrow(yield* store.getRecord("rule-state", "watch-due"));
        assert.strictEqual(saved.body.effect, "batch");
        assert.strictEqual(saved.body.defaultEffect, defaultEffect);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a passed deadline fires once however many checks see it", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.update(
        rig.records,
        (records) =>
          new Map([
            ...records,
            [
              worker,
              record(worker, {
                nextExpected: fact(
                  { label: "phase 3 settles", dueAt: at(60), basis: "reported" },
                  "status-tool",
                ),
              }),
            ],
          ]),
      );
      yield* ticks(6);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- Fix the sidebar: phase 3 settles was due at 10:31Z [deadline-passed; status-tool at 10:31Z]",
        SENTINEL_LINE("10:33"),
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a hold that runs out fires pause-reached-end once, in the panel", () =>
    Effect.gen(function* () {
      const { rig, rules } = yield* begin;
      yield* Ref.update(
        rig.records,
        (records) =>
          new Map([
            ...records,
            [worker, record(worker, { hold: { until: at(45), reason: "lunch", setBy: "person" } })],
          ]),
      );
      yield* ticks(4);
      assert.deepStrictEqual((yield* firesOf(rules, "pause-reached-end")).firesToday, [
        { at: at(60), threadId: worker, summary: "Fix the sidebar: its pause ended at 10:30Z" },
      ]);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  const flag: FrictionFlag = {
    at: "2026-12-13T09:00:00Z",
    by: "smith",
    area: "web",
    summary: "sidebar flickers",
    detail: "on every thread switch",
    status: "open",
    statusSource: "file",
  };

  it.effect("a flag opened after the first read fires once; a fixed one never does", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      yield* Ref.set(rig.flags, []);
      yield* ticks(1);
      yield* Ref.set(rig.flags, [
        flag,
        { ...flag, summary: "old crash", status: "fixed", statusSource: "overlay" },
      ]);
      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- host: web: sidebar flickers [friction-flag-opened; flags-file at 10:31Z]",
        SENTINEL_LINE("10:32"),
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  const flagKey = `${flag.at}\u0000${flag.summary}`;

  it.effect("a flag already open at the first start never fires, and is remembered as seen", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const { rig } = yield* begin;
      yield* Ref.set(rig.flags, [flag]);
      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:31")]);
      assert.deepStrictEqual(yield* store.getSetting("flagsSeeded"), Option.some([flagKey]));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("after a restart, a flag that opened while the server was down fires once", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("flagsSeeded", [], "2026-12-13T10:00:00.000Z");
      const { rig } = yield* begin;
      yield* Ref.set(rig.flags, [flag]);
      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- host: web: sidebar flickers [friction-flag-opened; flags-file at 10:30Z]",
        SENTINEL_LINE("10:31"),
      ]);

      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:33")]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("after a restart, a flag that was open at the first start stays silent", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("flagsSeeded", [flagKey], "2026-12-13T10:00:00.000Z");
      const { rig } = yield* begin;
      yield* Ref.set(rig.flags, [flag]);
      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [SENTINEL_LINE("10:31")]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a gap in machine readings does not count as lasting overload", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const busy = host({ memory: { totalBytes: 100, usedBytes: 95, agentsBytes: null } });
      yield* Ref.set(rig.machine, busy);
      yield* ticks(1);
      yield* nextMessage;
      yield* Ref.set(rig.machine, null);
      yield* ticks(40);
      yield* Ref.set(rig.machine, busy);
      yield* ticks(30);
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* ticks(1);
      assert.include((yield* nextMessage).text, "overloaded for 15 min");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a restart does not repeat a routing-drift alarm fired within the last day", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putRecord({
        kind: "rule-state",
        id: "routing-drift",
        status: null,
        threadId: null,
        createdAt: at(-3600),
        updatedAt: at(-3600),
        body: {
          id: "routing-drift",
          effect: "batch",
          defaultEffect: "batch",
          snoozedUntil: null,
          lastFiredAt: at(-3600),
        },
      });
      const { rig, rules } = yield* begin;
      yield* Ref.set(rig.mix, {
        window: "24h",
        claude: 0.8,
        codex: 0.2,
        other: 0,
        codexShare: 0.2,
        target: { codexShare: 0.5, tolerance: 0.1 },
      });
      yield* ticks(3);
      assert.strictEqual((yield* firesOf(rules, "routing-drift")).lastFiredAt, at(-3600));
      yield* ticks(23 * 120);
      assert.notStrictEqual((yield* firesOf(rules, "routing-drift")).lastFiredAt, at(-3600));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("spend wakes once at $50, at each doubling and near and over a ceiling", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const spend = (
        usd: number,
        ceilingUsd: number | null = null,
        overrides: Partial<CoordinatorThreadRecord> = {},
        since?: string,
      ) =>
        Ref.set(
          rig.records,
          new Map([
            [
              worker,
              record(worker, {
                provider: fact({ providerKind: "claudeAgent", model: "claude-opus-5-5" }),
                spend: fact(
                  {
                    usd,
                    ceilingUsd,
                    ceilingSource: ceilingUsd === null ? null : ("status-tool" as const),
                    driverUsd: usd - 20,
                    helpersUsd: 20,
                    unpricedTurns: 0,
                    ...(since === undefined ? {} : { since }),
                  },
                  "usage-pricing",
                ),
                ...overrides,
              }),
            ],
            [other, record(other)],
          ]),
        );
      const wake = Effect.gen(function* () {
        yield* ticks(2);
        yield* sentinel;
        return linesOf((yield* nextMessage).text)
          .filter((line) => line.includes("[thread-spend"))
          .map((line) => line.split(" [")[0]);
      });
      yield* spend(49.9);
      assert.deepStrictEqual(yield* wake, []);
      yield* spend(60);
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $60 spent, $20 of it by helpers, on claude-opus-5-5; passed $50",
      ]);
      yield* spend(99);
      assert.deepStrictEqual(yield* wake, []);
      yield* spend(253);
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $253 spent, $20 of it by helpers, on claude-opus-5-5; passed $200",
      ]);
      yield* spend(253, 300);
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $253 spent since the chat began, $20 of it by helpers, on claude-opus-5-5; close to its $300 ceiling",
      ]);
      yield* spend(300, 300);
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $300 spent since the chat began, $20 of it by helpers, on claude-opus-5-5; over its $300 ceiling",
      ]);
      // A limit with a start: the alert is about this job, and names what is still spending.
      yield* spend(
        40,
        25,
        { helpers: fact({ claude: 0, codex: 1, running: ["Build the export"] }) },
        "2026-12-13T09:00:00.000Z",
      );
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $40 spent on this job, $20 of it by helpers, on claude-opus-5-5; over its $25 ceiling; still running: Build the export",
      ]);
      // The same ceiling on the next job is news again.
      yield* spend(40, 25, {}, "2026-12-13T11:00:00.000Z");
      assert.deepStrictEqual(yield* wake, [
        "- Fix the sidebar: $40 spent on this job, $20 of it by helpers, on claude-opus-5-5; over its $25 ceiling",
      ]);
      yield* spend(900, null, { group: "done" });
      assert.deepStrictEqual(yield* wake, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("routing-drift stays quiet above the target and repeats daily while short of it", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const mix = (codexShare: number): ModelMix => ({
        window: "24h",
        claude: 1 - codexShare,
        codex: codexShare,
        other: 0,
        codexShare,
        target: { codexShare: 0.5, tolerance: 0.1 },
      });
      const drifts = Effect.gen(function* () {
        yield* sentinel;
        return linesOf((yield* nextMessage).text).filter((line) => line.includes("[routing-drift"))
          .length;
      });
      yield* Ref.set(rig.mix, mix(0.9));
      yield* ticks(3);
      assert.strictEqual(yield* drifts, 0);
      yield* Ref.set(rig.mix, mix(0.2));
      yield* ticks(3);
      assert.strictEqual(yield* drifts, 1);
      yield* ticks(3);
      assert.strictEqual(yield* drifts, 0);
      yield* ticks(24 * 120);
      yield* sentinel;
      const sent = [yield* nextMessage, ...(yield* Queue.clear(rig.sent))];
      assert.strictEqual(
        sent.flatMap(({ text }) => linesOf(text)).filter((line) => line.includes("[routing-drift"))
          .length,
        1,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("the model mix fires routing-drift once it leaves the target's tolerance", () =>
    Effect.gen(function* () {
      const { rig } = yield* begin;
      const mix = (codexShare: number): ModelMix => ({
        window: "24h",
        claude: 1 - codexShare,
        codex: codexShare,
        other: 0,
        codexShare,
        target: { codexShare: 0.5, tolerance: 0.15 },
      });
      yield* Ref.set(rig.mix, mix(0.4));
      yield* ticks(1);
      yield* Ref.set(rig.mix, mix(0.2));
      yield* ticks(3);
      yield* sentinel;
      assert.deepStrictEqual(linesOf((yield* nextMessage).text), [
        "- host: Codex took 20% of the last 24 hours against a 50% target (tolerance 15%) [routing-drift; usage-pricing at 10:31Z]",
        SENTINEL_LINE("10:32"),
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("approved parts nobody started", () => {
  const ready = (part: string, minutesAgo: number) => ({
    part,
    since: at(-minutesAgo * 60),
    stamp: at(-minutesAgo * 60),
  });
  /** `shell` is being built in the worker's folder; `parts` are the ones that could start. */
  const building = Effect.fnUntraced(function* (
    parts: InitiativeParts["ready"],
    building: Partial<DispatchRunView> = {},
  ) {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putDispatchRun({
      pid: 1,
      openedAt: at(-7200),
      view: run({
        part: "shell",
        initiative: "refresh",
        state: "open",
        outcome: null,
        lastRowAt: at(-30),
        ...building,
      }),
    });
    const rig = yield* Rig;
    yield* Ref.set(rig.initiative, { ids: ["shell", "icons", "rows"], ready: parts });
  });
  const summaries = (rules: WakeRules["Service"]) =>
    Effect.map(firesOf(rules, "idle-nothing-to-wait-on"), ({ firesToday }) =>
      firesToday.map(({ summary }) => summary).toSorted(),
    );

  it.effect("wakes once for each part ready over an hour, also after a restart", () =>
    Effect.gen(function* () {
      yield* building([ready("icons", 61), ready("rows", 61)]);
      yield* begin;
      yield* ticks(3);
      yield* sentinel;
      const lines = linesOf((yield* nextMessage).text).filter((line) => line.includes("refresh"));
      assert.lengthOf(lines, 2);
      const restarted = Context.get(yield* Layer.build(Layer.fresh(rulesLayer)), WakeRules);
      yield* restarted.start();
      yield* ticks(3);
      const fired = yield* summaries(restarted);
      assert.lengthOf(fired, 2);
      assert.include(fired[0], "refresh: part icons could start 1 h 1 min ago");
      assert.include(fired[1], "refresh: part rows could start 1 h 1 min ago");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("waits ten minutes for approved work to start", () =>
    Effect.gen(function* () {
      yield* building([ready("icons", 9)]);
      const { rules } = yield* begin;
      yield* ticks(1);
      assert.deepStrictEqual(yield* summaries(rules), []);
      const listed = yield* rules.unstartedParts;
      assert.deepStrictEqual(
        listed.map(({ initiative, part }) => [initiative, part]),
        [["refresh", "icons"]],
      );
      yield* ticks(2);
      assert.lengthOf(yield* summaries(rules), 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    { name: "a run already names the part", part: "shell", run: {} },
    { name: "a live run goes by a name no part has", part: "icons", run: { part: "wave-1" } },
    { name: "a driver's folder is named after the part", part: "sidebar", run: {} },
  ])("stays silent when $name", (testCase) =>
    Effect.gen(function* () {
      yield* building([ready(testCase.part, 61)], testCase.run);
      const { rules } = yield* begin;
      yield* ticks(3);
      assert.deepStrictEqual(yield* summaries(rules), []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("finds a launched driver that ran nothing, and waits while it works", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* recordLaunch(store, parent, {
        initiativeId: "refresh",
        launcherThreadId: coordinator,
        orchestratorSession: null,
        providerInstance: null,
        recordedAt: at(-7200),
      });
      const { rules, rig } = yield* begin;
      yield* Ref.set(rig.threadStates, new Map([[parent, { ...quiet, turnRunning: true }]]));
      yield* Ref.set(rig.initiative, { ids: ["icons"], ready: [ready("icons", 61)] });
      yield* ticks(2);
      assert.deepStrictEqual(yield* summaries(rules), []);
      yield* Ref.set(rig.threadStates, new Map());
      yield* ticks(2);
      assert.lengthOf(yield* summaries(rules), 1);
    }).pipe(Effect.provide(testLayer)),
  );
});
