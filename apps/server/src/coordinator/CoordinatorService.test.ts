import {
  CoordinatorCallId,
  CoordinatorError,
  GrantEntryId,
  StandingOrderId,
  WatchId,
  ProjectId,
  RunId,
  ThreadId,
  type CallDraft,
  type CoordinatorThreadRecord,
  type DelegateRegistration,
  type Fact,
  type ModelMix,
  type CoordinatorSnapshot,
  type CoordinatorSpend,
  type RuleEffect,
  type RuleId,
  type SourceHealth,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CoordinatorCalls } from "./CoordinatorCalls.ts";
import { CoordinatorGrant } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry, type RegistryChange } from "./CoordinatorRegistry.ts";
import {
  CoordinatorInputs,
  CoordinatorService,
  isCoordinatorThread,
  layer as serviceLayer,
  overseerOf,
  readsLayer,
  unavailable,
} from "./CoordinatorService.ts";
import { DispatchFeedIngest } from "./DispatchFeedIngest.ts";
import { EvidenceHelper } from "./EvidenceHelper.ts";
import { StandingOrders } from "./StandingOrders.ts";
import { WakeRules } from "./WakeRules.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

const START = Date.parse("2026-12-13T10:30:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(START + seconds * 1000));
const coordinator = ThreadId.make("thread:coordinator");
const registered = ThreadId.make("thread:registered");
const unlisted = ThreadId.make("thread:unlisted");
const worker = ThreadId.make("thread:worker");
const other = ThreadId.make("thread:other");
const stranger = ThreadId.make("thread:stranger");
const person = { kind: "person" } as const;
const helper = { kind: "thread", threadId: worker } as const;

const fact = <A>(
  value: A | null,
  source: Fact<A>["source"] = "rucode-events",
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt: at(0), budgetSeconds });

const record = (
  threadId: ThreadId,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => ({
  threadId,
  projectId: ProjectId.make("project:rucode"),
  title: `Title of ${threadId}`,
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

const live = (
  source: SourceHealth["source"],
  heardAt: string,
  state: SourceHealth["state"] = "live",
): SourceHealth => ({
  source,
  state,
  lastHeardAt: heardAt as SourceHealth["lastHeardAt"],
  budgetSeconds: 3600,
});

class Rig extends Context.Service<
  Rig,
  {
    readonly records: Ref.Ref<ReadonlyArray<CoordinatorThreadRecord>>;
    readonly coordinatorThread: Ref.Ref<ThreadId | null>;
    readonly eventsHealth: Ref.Ref<SourceHealth["state"]>;
    readonly changes: PubSub.PubSub<RegistryChange>;
    readonly ruleEdits: Ref.Ref<ReadonlyArray<string>>;
    readonly grantEdits: Ref.Ref<ReadonlyArray<string>>;
    readonly grantReads: Ref.Ref<number>;
    readonly reached: Ref.Ref<ReadonlyArray<string>>;
    readonly delegateReads: Ref.Ref<ReadonlyArray<ThreadId | null>>;
    readonly states: Ref.Ref<ReadonlyArray<{ readonly id: RuleId; readonly effect: RuleEffect }>>;
  }
>()("t3/coordinator/CoordinatorService.test/Rig") {}

const rigLayer = Layer.effect(
  Rig,
  Effect.gen(function* () {
    return Rig.of({
      records: yield* Ref.make<ReadonlyArray<CoordinatorThreadRecord>>([record(worker)]),
      coordinatorThread: yield* Ref.make<ThreadId | null>(coordinator),
      eventsHealth: yield* Ref.make<SourceHealth["state"]>("live"),
      changes: yield* PubSub.unbounded<RegistryChange>(),
      ruleEdits: yield* Ref.make<ReadonlyArray<string>>([]),
      grantEdits: yield* Ref.make<ReadonlyArray<string>>([]),
      grantReads: yield* Ref.make(0),
      reached: yield* Ref.make<ReadonlyArray<string>>([]),
      delegateReads: yield* Ref.make<ReadonlyArray<ThreadId | null>>([]),
      states: yield* Ref.make<ReadonlyArray<{ readonly id: RuleId; readonly effect: RuleEffect }>>([
        { id: "thread-asks-question", effect: "now" },
      ]),
    });
  }),
);

const inputs = Layer.effect(
  CoordinatorInputs,
  Effect.gen(function* () {
    const rig = yield* Rig;
    return CoordinatorInputs.of({
      thread: (threadId) =>
        Effect.succeed({ title: `Title of ${threadId}`, parentThreadId: null, worktreePath: null }),
      machine: Effect.succeed({
        value: null,
        source: "referee" as const,
        observedAt: at(0),
        budgetSeconds: 30,
        sources: [],
      }),
      flags: () => Effect.succeed(null),
      modelMix: () => Effect.succeed(fact<ModelMix>(null, "usage-pricing", 600)),
      spend: () => Effect.succeed(fact<CoordinatorSpend>(null, "usage-pricing", 600)),
      delegate: (threadId) =>
        Effect.gen(function* () {
          yield* Ref.update(rig.delegateReads, (reads) => [...reads, threadId]);
          const value: DelegateRegistration =
            threadId === null
              ? { state: "no-coordinator", threadId: null, reason: null }
              : threadId === registered
                ? { state: "registered", threadId, reason: null }
                : { state: "not-registered", threadId, reason: "not in the delegate list" };
          return {
            value,
            source: "dispatch-cli" as const,
            observedAt: at(0),
            budgetSeconds: 600,
            sources: [live("dispatch-cli", at(0))],
          };
        }),
    });
  }),
);

const doubles = Layer.unwrap(
  Effect.gen(function* () {
    const rig = yield* Rig;
    const noteRule = (entry: string) => Ref.update(rig.ruleEdits, (edits) => [...edits, entry]);
    const reach = (what: string) =>
      Ref.update(rig.reached, (reached) => [...reached, what]).pipe(Effect.as({} as never));
    return Layer.mergeAll(
      Layer.mock(CoordinatorRegistry)({
        start: () => Effect.void,
        records: Ref.get(rig.records),
        record: (threadId) =>
          Effect.flatMap(Ref.get(rig.records), (records) => {
            const found = records.find((entry) => entry.threadId === threadId);
            return found === undefined
              ? Effect.fail(new CoordinatorError({ reason: "not_found", detail: threadId }))
              : Effect.succeed(found);
          }),
        coordinatorThreadId: Ref.get(rig.coordinatorThread),
        setCoordinatorThread: (threadId) => Ref.set(rig.coordinatorThread, threadId),
        sourceHealth: Effect.map(Ref.get(rig.eventsHealth), (state) =>
          live("rucode-events", at(0), state),
        ),
        changes: Stream.fromPubSub(rig.changes),
        oversee: (input) => reach(`oversee:${input.threadId}:${input.reason}`),
        release: (threadId) => reach(`release:${threadId}`),
        setStage: (threadId) => reach(`setStage:${threadId}`),
        setHold: (threadId) => reach(`setHold:${threadId}`),
        estimate: (threadId) => reach(`estimate:${threadId}`),
        reportStatus: (threadId) =>
          Ref.update(rig.reached, (reached) => [...reached, `reportStatus:${threadId}`]).pipe(
            Effect.as({ stageIgnored: null }),
          ),
      }),
      Layer.mock(DispatchFeedIngest)({
        start: Effect.void,
        runs: Effect.succeed([]),
        changes: Stream.empty,
        health: Effect.succeed(live("dispatch-feed", at(0))),
      }),
      Layer.mock(CoordinatorCalls)({
        open: Effect.succeed([]),
        reviewedToday: Effect.succeed([]),
        implementationToday: Effect.succeed([]),
        changes: Stream.empty,
        raise: (caller) =>
          reach(`raise:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        complete: (callId) => reach(`complete:${callId}`),
      }),
      Layer.mock(CoordinatorGrant)({
        entries: Ref.update(rig.grantReads, (reads) => reads + 1).pipe(Effect.as([])),
        check: (caller) =>
          reach(`check:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        recordCreation: (caller) =>
          reach(`recordCreation:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        completeDeletion: () => reach("completeDeletion"),
        upsert: (_caller, input) =>
          Ref.update(rig.grantEdits, (edits) => [...edits, `upsert:${input.label}`]).pipe(
            Effect.andThen(Effect.die("unexpected grant upsert")),
          ),
        retire: (_caller, id) =>
          Ref.update(rig.grantEdits, (edits) => [...edits, `retire:${id}`]).pipe(
            Effect.andThen(Effect.void),
          ),
      }),
      Layer.mock(StandingOrders)({
        watches: Effect.succeed([]),
        list: Effect.succeed([]),
        upsert: () => reach("upsertOrder"),
        retire: (id) => reach(`retireOrder:${id}`),
        watch: () => reach("watch"),
        removeWatch: (id) => reach(`removeWatch:${id}`),
      }),
      Layer.mock(WakeRules)({
        start: () => Effect.void,
        states: Effect.map(Ref.get(rig.states), (states) =>
          states.map((state) => ({
            id: state.id,
            effect: state.effect,
            defaultEffect: state.effect,
            snoozedUntil: null,
            firesToday: [],
            lastFiredAt: null,
          })),
        ),
        setEffect: (_caller, ruleId, effect) => noteRule(`${ruleId}=${effect}`),
        snooze: (_caller, ruleId, until) => noteRule(`${ruleId} snoozed until ${until}`),
      }),
      Layer.mock(WakeScheduler)({
        start: () => Effect.void,
        pending: Effect.succeed([]),
        nextBatchAt: Effect.succeed(null),
        cacheWindow: Effect.succeed(null),
        lastWake: Effect.succeed(null),
      }),
      Layer.mock(EvidenceHelper)({}),
    );
  }),
);

const stack = serviceLayer.pipe(
  Layer.provideMerge(readsLayer),
  Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
  Layer.provideMerge(rigLayer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

// The loops sleep on the test clock from the moment the layer builds, so it must already read START
// then; setting it afterwards replays every sleep between 1970 and START.
const testLayer = Layer.unwrap(TestClock.setTime(START).pipe(Effect.as(stack)));

const begin = Effect.yieldNow;

const publishFailure = Effect.flatMap(Rig, (rig) =>
  PubSub.publish(rig.changes, {
    kind: "thread-run-failed",
    threadId: worker,
    runId: RunId.make("run:worker"),
    errorClass: null,
  }),
);

const retitle = (title: string) =>
  Effect.flatMap(Rig, (rig) =>
    Ref.set(rig.records, [record(worker, { title })]).pipe(Effect.andThen(publishFailure)),
  );

const refusalOf = <A>(effect: Effect.Effect<A, CoordinatorError>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure.reason : "succeeded",
  );

describe("the snapshot a person sees", () => {
  it.effect("carries value null for a fact past its budget and keeps the facts inside theirs", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, {
          stage: fact(
            { stage: "building", step: null, stageSource: "coordinator" },
            "coordinator",
            60,
          ),
          helpers: fact({ claude: 2, codex: 1 }, "rucode-events", 600),
        }),
      ]);
      yield* TestClock.adjust("120 seconds");
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      const thread = snapshot.threads[0]!;
      assert.strictEqual(thread.stage.value, null);
      assert.deepStrictEqual(thread.stage.observedAt, at(0));
      assert.deepStrictEqual(thread.helpers.value, { claude: 2, codex: 1 });
      assert.strictEqual(thread.health, "stale");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps a fact that is exactly at its budget", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, {
          stage: fact(
            { stage: "building", step: null, stageSource: "coordinator" },
            "coordinator",
            60,
          ),
        }),
      ]);
      yield* TestClock.adjust("60 seconds");
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      assert.deepStrictEqual(snapshot.threads[0]!.stage.value, {
        stage: "building",
        step: null,
        stageSource: "coordinator",
      });
      assert.strictEqual(snapshot.threads[0]!.health, "ok");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("nulls a fact whose source has gone silent even inside its own budget", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, { helpers: fact({ claude: 2, codex: 1 }, "rucode-events", 99999) }),
      ]);
      const service = yield* CoordinatorService;
      const before = yield* service.snapshot(person);
      assert.deepStrictEqual(before.threads[0]!.helpers.value, { claude: 2, codex: 1 });
      yield* Ref.set(rig.eventsHealth, "silent");
      const after = yield* service.snapshot(person);
      assert.strictEqual(after.threads[0]!.helpers.value, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lists at most 100 threads", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(
        rig.records,
        Array.from({ length: 105 }, (_, index) => record(ThreadId.make(`thread:many-${index}`))),
      );
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.threads.length, 100);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the snapshot stream", () => {
  it.effect(
    "sends the current snapshot first and one snapshot for two changes inside a second",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
        yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
          Queue.offer(emitted, snapshot),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        const first = yield* Queue.take(emitted);
        assert.deepStrictEqual(
          first.threads.map((thread) => thread.title),
          ["Title of thread:worker"],
        );

        yield* retitle("first edit");
        yield* TestClock.adjust("300 millis");
        yield* retitle("second edit");
        yield* TestClock.adjust("2 seconds");

        const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
          snapshot.threads.map((thread) => thread.title),
        );
        assert.deepStrictEqual(titles, [["second edit"]]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("holds a change back for the whole second whatever asks for a snapshot meanwhile", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);

      yield* retitle("edit");
      yield* TestClock.adjust("100 millis");
      const viewed = yield* service.snapshot(person);
      assert.strictEqual(viewed.threads[0]!.title, "edit");
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);

      yield* service.setSettings(person, { dailyBudgetUsd: 5 });
      yield* service.setCoordinatorThread(person, coordinator);
      yield* service.setFlagStatus(person, { at: "t", summary: "s", status: "fixed" });
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);

      yield* TestClock.adjust("2 seconds");
      const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
        snapshot.threads.map((thread) => thread.title),
      );
      assert.deepStrictEqual(titles, [["edit"]]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends the next change as its own snapshot once the second has passed", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);

      yield* retitle("first edit");
      yield* TestClock.adjust("2 seconds");
      yield* retitle("second edit");
      yield* TestClock.adjust("2 seconds");

      const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
        snapshot.threads.map((thread) => thread.title),
      );
      assert.deepStrictEqual(titles, [["first edit"], ["second edit"]]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "re-sends within 15 seconds when a fact has crossed its budget with nothing changing",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const rig = yield* Rig;
        yield* Ref.set(rig.records, [
          record(worker, {
            stage: fact(
              { stage: "building", step: null, stageSource: "coordinator" },
              "coordinator",
              20,
            ),
          }),
        ]);
        const service = yield* CoordinatorService;
        const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
        yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
          Queue.offer(emitted, snapshot),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        const first = yield* Queue.take(emitted);
        assert.notStrictEqual(first.threads[0]!.stage.value, null);

        yield* TestClock.adjust("16 seconds");
        yield* Queue.clear(emitted);
        yield* TestClock.adjust("16 seconds");

        const later = yield* Queue.clear(emitted);
        assert.strictEqual(later.length, 1);
        assert.strictEqual(later[0]!.threads[0]!.stage.value, null);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends nothing while nothing has changed", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);
      // The first machine sample lands one sampling period after the stream opens, and the
      // sweep that picks it up publishes one window later.
      yield* TestClock.adjust("16 seconds");
      yield* Queue.clear(emitted);
      yield* TestClock.adjust("60 seconds");
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the sampling loops", () => {
  const calls = { machine: 0, modelMix: 0, delegate: 0 };
  const defectFirst = <A, E, R>(name: keyof typeof calls, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => (++calls[name] === 1 ? Effect.die(new Error(`${name} defect`)) : effect));

  const defectiveInputs = Layer.effect(
    CoordinatorInputs,
    Effect.map(CoordinatorInputs, (real) => ({
      ...real,
      machine: defectFirst("machine", real.machine),
      modelMix: (target) => defectFirst("modelMix", real.modelMix(target)),
      delegate: (threadId) => defectFirst("delegate", real.delegate(threadId)),
    })),
  );
  const defectiveStack = serviceLayer.pipe(
    Layer.provideMerge(readsLayer),
    Layer.provideMerge(defectiveInputs),
    Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
    Layer.provideMerge(rigLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  it.effect("keep sampling after one of their reads dies", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* Stream.runDrain(service.subscribe(person)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* TestClock.adjust("11 minutes");

      assert.isAtLeast(calls.machine, 2);
      assert.isAtLeast(calls.modelMix, 2);
      assert.isAtLeast(calls.delegate, 2);
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          Effect.sync(() => Object.assign(calls, { machine: 0, modelMix: 0, delegate: 0 })).pipe(
            Effect.andThen(TestClock.setTime(START)),
            Effect.as(defectiveStack),
          ),
        ),
      ),
    ),
  );
});

describe("who may change what", () => {
  it.effect("refuses a thread caller that sets a rule effect, and touches no rule", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const reason = yield* refusalOf(service.setRuleEffect(helper, "thread-failed", "panel"));
      assert.strictEqual(reason, "grant_refused");
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the person set a rule effect and passes the rule and effect through", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      yield* service.setRuleEffect(person, "thread-failed", "panel");
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), ["thread-failed=panel"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a thread caller on every person-only method", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const callId = CoordinatorCallId.make("call_one");
      const refusals = yield* Effect.all({
        snooze: refusalOf(service.snoozeRule(helper, "thread-failed", null)),
        upsertGrant: refusalOf(
          service.upsertGrantEntry(helper, {
            section: "without-asking",
            action: "merge",
            label: "Merge",
            words: "merge it",
            saidOn: "2026-12-13",
            limits: {},
            enabled: true,
          }),
        ),
        retireGrant: refusalOf(service.retireGrantEntry(helper, GrantEntryId.make("grant_one"))),
        settings: refusalOf(service.setSettings(helper, { dailyBudgetUsd: 5 })),
        flagStatus: refusalOf(
          service.setFlagStatus(helper, { at: "t", summary: "s", status: "fixed" }),
        ),
        decide: refusalOf(service.decideCall(helper, callId, { action: "keep" })),
        askWhy: refusalOf(service.askWhy(helper, callId, "why?")),
        coordinatorThread: refusalOf(service.setCoordinatorThread(helper, worker)),
      });
      assert.deepStrictEqual(refusals, {
        snooze: "grant_refused",
        upsertGrant: "grant_refused",
        retireGrant: "grant_refused",
        settings: "grant_refused",
        flagStatus: "grant_refused",
        decide: "grant_refused",
        askWhy: "grant_refused",
        coordinatorThread: "grant_refused",
      });
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), []);
      assert.deepStrictEqual(yield* Ref.get(rig.grantEdits), []);
      assert.strictEqual(yield* Ref.get(rig.coordinatorThread), coordinator);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a person who tries to attach evidence, which only a helper thread does", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const reason = yield* refusalOf(
        service.attachEvidence(person, {
          callId: CoordinatorCallId.make("call_one"),
          items: [],
          noWorkToolEvidence: false,
        }),
      );
      assert.strictEqual(reason, "grant_refused");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails flags with source_unreadable while no flags file can be read", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* refusalOf(service.flags(person, {})), "source_unreadable");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("who may call which tool", () => {
  const asCoordinator = { kind: "thread", threadId: coordinator } as const;
  const asStranger = { kind: "thread", threadId: stranger } as const;
  const dueAt = at(3600);
  const draft = { threadId: worker } as unknown as CallDraft;
  const grantRequest = { request: { action: "restart-rucode" }, record: true } as const;
  const orderId = StandingOrderId.make("order_one");
  const watchId = WatchId.make("watch_one");

  const coordinatorOnly = (service: CoordinatorService["Service"]) => ({
    oversee: (caller: Parameters<typeof service.oversee>[0]) =>
      service.oversee(caller, { threadId: other, reason: "dispatch-driver" }),
    release: (caller: Parameters<typeof service.release>[0]) => service.release(caller, worker),
    setStage: (caller: Parameters<typeof service.setStage>[0]) =>
      service.setStage(caller, worker, { stage: "building" }),
    estimate: (caller: Parameters<typeof service.estimate>[0]) =>
      service.estimate(caller, worker, { label: "next", dueAt }),
    setHold: (caller: Parameters<typeof service.setHold>[0]) =>
      service.setHold(caller, { threadId: other, clear: true }),
    raiseCall: (caller: Parameters<typeof service.raiseCall>[0]) =>
      service.raiseCall(caller, draft),
    completeCall: (caller: Parameters<typeof service.completeCall>[0]) =>
      service.completeCall(caller, CoordinatorCallId.make("call_one"), {
        done: "applied",
        note: "done",
      } as never),
    checkGrant: (caller: Parameters<typeof service.checkGrant>[0]) =>
      service.checkGrant(caller, grantRequest),
    upsertStandingOrder: (caller: Parameters<typeof service.upsertStandingOrder>[0]) =>
      service.upsertStandingOrder(caller, { text: "x", scope: { kind: "all-overseen" } }),
    retireStandingOrder: (caller: Parameters<typeof service.retireStandingOrder>[0]) =>
      service.retireStandingOrder(caller, orderId),
    watch: (caller: Parameters<typeof service.watch>[0]) =>
      service.watch(caller, { label: "w", condition: "c", dueAt }),
    removeWatch: (caller: Parameters<typeof service.removeWatch>[0]) =>
      service.removeWatch(caller, watchId),
    snapshot: (caller: Parameters<typeof service.snapshot>[0]) => service.snapshot(caller),
    handoverContext: (caller: Parameters<typeof service.handoverContext>[0]) =>
      service.handoverContext(caller),
    machine: (caller: Parameters<typeof service.machine>[0]) => service.machine(caller),
    flags: (caller: Parameters<typeof service.flags>[0]) => service.flags(caller, {}),
  });

  it.effect("refuses a thread that is not the coordinator on every coordinator-only method", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const attempts = coordinatorOnly(service);
      const reasons: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (const [name, attempt] of Object.entries(attempts)) {
        for (const caller of [asStranger, helper]) {
          const key = `${name} by ${caller.threadId}`;
          reasons[key] = yield* refusalOf(attempt(caller));
          expected[key] = "grant_refused";
        }
      }
      assert.deepStrictEqual(reasons, expected);
      assert.deepStrictEqual(yield* Ref.get(rig.reached), []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the coordinator and the person through to the same methods", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const attempts = coordinatorOnly(service);
      for (const caller of [asCoordinator, person]) {
        for (const [name, attempt] of Object.entries(attempts)) {
          const reason = yield* refusalOf(attempt(caller));
          assert.notStrictEqual(reason, "grant_refused", `${name} by ${caller.kind}`);
        }
      }
      const reached = yield* Ref.get(rig.reached);
      assert.include(reached, `raise:${coordinator}`);
      assert.include(reached, "raise:person");
      assert.include(reached, `check:${coordinator}`);
      assert.include(reached, "check:person");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets a thread report its own status and hold itself, and no other thread's", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const report = { update: "going", needs: "nothing" } as const;

      assert.strictEqual(
        yield* refusalOf(service.reportStatus(asStranger, worker, report)),
        "grant_refused",
      );
      assert.strictEqual(
        yield* refusalOf(service.reportStatus(helper, other, report)),
        "grant_refused",
      );
      assert.strictEqual(
        yield* refusalOf(service.setHold(helper, { threadId: other, clear: true })),
        "grant_refused",
      );
      assert.deepStrictEqual(yield* Ref.get(rig.reached), []);

      yield* service.reportStatus(helper, worker, report);
      yield* service.setHold(helper, { threadId: worker, clear: true });
      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `reportStatus:${worker}`,
        `setHold:${worker}`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("passes the real caller to the ledger and to the call grant check", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;

      yield* service.recordCreation(asStranger, { kind: "folder", path: "/tmp/x" });
      yield* service.recordCreation(person, { kind: "folder", path: "/tmp/x" });
      yield* service.raiseCall(asCoordinator, draft);

      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `recordCreation:${stranger}`,
        "recordCreation:person",
        `raise:${coordinator}`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "rebuilds the snapshot after a grant check, a recorded creation or a finished delete",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        const rig = yield* Rig;
        const builds = Ref.get(rig.grantReads);
        const target = { kind: "folder", path: "/tmp/x" } as const;
        const actions = {
          checkGrant: service.checkGrant(asCoordinator, grantRequest),
          recordCreation: service.recordCreation(asCoordinator, target),
          completeDeletion: service.completeDeletion(asCoordinator, target),
        };
        for (const [name, action] of Object.entries(actions)) {
          yield* TestClock.adjust("2 seconds");
          const before = yield* builds;
          yield* action;
          yield* TestClock.adjust("2 seconds");
          assert.isAbove(yield* builds, before, name);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never lets a caller choose a server-only reason to oversee", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;

      for (const caller of [asCoordinator, person]) {
        for (const reason of ["launched-by-coordinator", "evidence-helper"] as const) {
          assert.strictEqual(
            yield* refusalOf(service.oversee(caller, { threadId: other, reason })),
            "grant_refused",
          );
        }
      }
      assert.strictEqual(
        yield* refusalOf(service.oversee(asCoordinator, { threadId: other })),
        "grant_refused",
      );
      yield* service.oversee(asCoordinator, { threadId: other, reason: "dispatch-driver" });
      yield* service.oversee(person, { threadId: other });

      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `oversee:${other}:dispatch-driver`,
        `oversee:${other}:marked-by-person`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("turn context", () => {
  it.effect("is null for a thread that is not overseen", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* service.turnContextFor(stranger), null);
      assert.strictEqual(yield* service.overseerOf(stranger), null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("is null for a thread whose overseeing was released", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      const base = record(other);
      yield* Ref.set(rig.records, [{ ...base, link: { ...base.link, releasedAt: at(-60) } }]);
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* service.turnContextFor(other), null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("names the overseer of an overseen thread", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.deepStrictEqual(yield* service.overseerOf(worker), {
        threadId: coordinator,
        title: "Title of thread:coordinator",
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the dispatch delegate registration", () => {
  it.effect("reads the registration for the coordinator thread at start", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      assert.deepStrictEqual(yield* Ref.get(rig.delegateReads), [coordinator]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows not-registered for a thread the reader does not list", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, unlisted);
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.coordinatorThreadId, unlisted);
      assert.deepStrictEqual(snapshot.delegate.value, {
        state: "not-registered",
        threadId: unlisted,
        reason: "not in the delegate list",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows registered for a thread the reader lists", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      const snapshot = yield* service.snapshot(person);
      assert.deepStrictEqual(snapshot.delegate.value, {
        state: "registered",
        threadId: registered,
        reason: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows no-coordinator once the coordinator thread is cleared", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      yield* service.setCoordinatorThread(person, null);
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.delegate.value?.state, "no-coordinator");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("reads the registration again every 10 minutes", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* TestClock.adjust("9 minutes");
      assert.strictEqual((yield* Ref.get(rig.delegateReads)).length, 1);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual((yield* Ref.get(rig.delegateReads)).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "tells the coordinator in one line that a person's dispatch decisions will wait when it is not registered",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        yield* service.setCoordinatorThread(person, unlisted);
        const { text } = yield* service.handoverContext(person);
        const line = text.split("\n").filter((entry) => entry.startsWith("Dispatch delegate"));
        assert.deepStrictEqual(line, [
          "Dispatch delegate registration: this thread is not registered, so dispatch decisions that need a person will wait for the person until they register it.",
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("says it is registered, without the waiting warning, when it is", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      const { text } = yield* service.handoverContext(person);
      assert.include(text, "this thread is registered");
      assert.notInclude(text, "will wait for Biruk");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the dead letters", () => {
  const letterId = "dead_41";
  const seedLetter = Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putRecord({
      kind: "dead-letter",
      id: letterId,
      status: "unread",
      threadId: worker,
      createdAt: at(0),
      updatedAt: at(0),
      body: {
        sequence: 41,
        type: "runtime-request.updated",
        cause: "disk full",
        summary: "event 41 (runtime-request.updated) was skipped after 5 failures",
        at: at(0),
      },
    });
    return store;
  });
  const deadLetterSource = (snapshot: CoordinatorSnapshot) =>
    snapshot.sources.find((source) => source.source === "dead-letters");

  it.effect("shows an unread one as its own failed source and leaves every fact readable", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* seedLetter;
      const service = yield* CoordinatorService;

      const snapshot = yield* service.snapshot(person);

      assert.strictEqual(deadLetterSource(snapshot)?.state, "failed");
      assert.include(deadLetterSource(snapshot)?.detail ?? "", "event 41");
      assert.include(deadLetterSource(snapshot)?.detail ?? "", `1 unread, latest ${letterId}`);
      assert.strictEqual(
        snapshot.sources.find((source) => source.source === "rucode-events")?.state,
        "live",
      );
      assert.deepStrictEqual(snapshot.threads[0]!.helpers.value, { claude: 0, codex: 0 });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("counts every unread letter and names the latest one's record", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const [first] = yield* store.listRecords({ kind: "dead-letter", limit: 1 });
      yield* store.putRecord({
        ...first!,
        id: "dead_42",
        createdAt: at(1),
        updatedAt: at(1),
        body: { ...first!.body, sequence: 42, at: at(1) },
      });
      const service = yield* CoordinatorService;

      const detail = deadLetterSource(yield* service.snapshot(person))?.detail ?? "";

      assert.include(detail, "2 unread, latest dead_42");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("logs why the dead letters cannot be read and still reports the source failed", () => {
    const unreadable = Layer.effect(
      CoordinatorStore.CoordinatorStore,
      Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
        ...real,
        listRecords: ((input) =>
          input.kind === "dead-letter"
            ? Effect.fail(
                new PersistenceSqlError({ operation: "listRecords", detail: "disk full" }),
              )
            : real.listRecords(input)) as typeof real.listRecords,
      })),
    );
    const warnings: Array<string> = [];
    const capture = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      }),
    ]);
    return Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;

      const source = deadLetterSource(yield* service.snapshot(person));

      assert.strictEqual(source?.state, "failed");
      assert.strictEqual(source?.detail, "The dead letters cannot be read.");
      assert.isTrue(warnings.some((line) => line.includes("dead letters")));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          capture,
          Layer.unwrap(
            TestClock.setTime(START).pipe(
              Effect.as(
                serviceLayer.pipe(
                  Layer.provideMerge(readsLayer),
                  Layer.provideMerge(
                    Layer.mergeAll(
                      doubles,
                      inputs,
                      unreadable.pipe(Layer.provideMerge(CoordinatorStore.layer)),
                    ),
                  ),
                  Layer.provideMerge(rigLayer),
                  Layer.provideMerge(SqlitePersistence.layerMemory),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("shows the source as live once the person marks the letter read", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const service = yield* CoordinatorService;
      assert.strictEqual(deadLetterSource(yield* service.snapshot(person))?.state, "failed");

      yield* service.markDeadLetterRead(person, letterId);
      yield* service.markDeadLetterRead(person, letterId);

      assert.strictEqual(deadLetterSource(yield* service.snapshot(person))?.state, "live");
      assert.strictEqual(
        (yield* store.listRecords({ kind: "dead-letter", limit: 10 }))[0]?.status,
        "read",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets only the person mark one read, and names a letter that is not there", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const service = yield* CoordinatorService;
      const asCoordinator = { kind: "thread", threadId: coordinator } as const;

      for (const caller of [asCoordinator, helper]) {
        assert.strictEqual(
          yield* refusalOf(service.markDeadLetterRead(caller, letterId)),
          "grant_refused",
          caller.threadId,
        );
      }
      assert.strictEqual(
        (yield* store.listRecords({ kind: "dead-letter", status: "unread", limit: 10 })).length,
        1,
      );
      assert.strictEqual(
        yield* refusalOf(service.markDeadLetterRead(person, "dead_999")),
        "not_found",
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("when the coordinator is not running", () => {
  it.effect("fails every call with not_configured and reports no coordinator thread", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* refusalOf(unavailable.snapshot(person)), "not_configured");
      assert.strictEqual(
        yield* refusalOf(unavailable.setRuleEffect(person, "thread-failed", "panel")),
        "not_configured",
      );
      assert.strictEqual(yield* unavailable.isCoordinatorThread(coordinator), false);
      assert.strictEqual(yield* unavailable.overseerOf(worker), null);
      const streamed = yield* Effect.result(Stream.runCollect(unavailable.subscribe(person)));
      assert.isTrue(Result.isFailure(streamed));
    }),
  );
});

describe("what the hosting code can ask without the service", () => {
  it.effect("the free functions answer false and null when the service is absent", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* isCoordinatorThread(coordinator), false);
      assert.strictEqual(yield* overseerOf(worker), null);
    }),
  );
});
