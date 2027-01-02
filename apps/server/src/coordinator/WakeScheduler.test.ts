import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProviderThreadId,
  ThreadId,
  RunId,
  EventId,
} from "@t3tools/contracts/baseSchemas";
import { WakeId, type CacheWindow, type Fact, type WakeItem } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import { StopSwitch } from "../chief/services.ts";
import * as CoordinatorFreshStart from "../mcp/toolkits/coordinator/freshStart.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import {
  CacheWindowSource,
  PersonActivity,
  WakeDelivery,
  WakeDeliveryError,
  WakeScheduler,
  cacheWindowLayer,
  deliveryLayer,
  layer as schedulerLayer,
} from "./WakeScheduler.ts";

const START = Date.parse("2026-12-13T10:30:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(START + seconds * 1000));
const coordinator = ThreadId.make("thread:coordinator");
const worker = ThreadId.make("thread:worker");
const docs = ThreadId.make("thread:docs");

interface Sent {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
}

class Rig extends Context.Service<
  Rig,
  {
    readonly coordinator: Ref.Ref<ThreadId | null>;
    readonly window: Ref.Ref<CacheWindow>;
    readonly failures: Ref.Ref<number>;
    readonly attempts: Queue.Queue<Sent>;
    readonly sent: Queue.Queue<Sent>;
    readonly queued: Ref.Ref<ReadonlyMap<MessageId, RunId>>;
    readonly withdrawn: Ref.Ref<ReadonlyArray<RunId>>;
  }
>()("t3/coordinator/WakeScheduler.test/Rig") {}

const window = (windowSeconds: 300 | 3600, lapsesInSeconds: number): CacheWindow => ({
  windowSeconds,
  lastModelCallAt: at(lapsesInSeconds - windowSeconds),
  lapsesAt: at(lapsesInSeconds),
});

const rigLayer = Layer.effect(
  Rig,
  Effect.gen(function* () {
    return Rig.of({
      coordinator: yield* Ref.make<ThreadId | null>(coordinator),
      window: yield* Ref.make(window(3600, 40 * 60)),
      failures: yield* Ref.make(0),
      attempts: yield* Queue.unbounded<Sent>(),
      sent: yield* Queue.unbounded<Sent>(),
      queued: yield* Ref.make<ReadonlyMap<MessageId, RunId>>(new Map()),
      withdrawn: yield* Ref.make<ReadonlyArray<RunId>>([]),
    });
  }),
);

const doubles = Layer.unwrap(
  Effect.gen(function* () {
    const rig = yield* Rig;
    return Layer.mergeAll(
      Layer.mock(CoordinatorRegistry)({ coordinatorThreadId: Ref.get(rig.coordinator) }),
      Layer.succeed(
        CacheWindowSource,
        CacheWindowSource.of({
          read: (threadId) =>
            Effect.gen(function* () {
              if (threadId !== (yield* Ref.get(rig.coordinator))) {
                return yield* Effect.die(`window read for ${threadId}`);
              }
              return {
                value: yield* Ref.get(rig.window),
                source: "session-file",
                observedAt: at(0),
                budgetSeconds: 6 * 3600,
              } satisfies Fact<CacheWindow>;
            }),
        }),
      ),
      Layer.succeed(
        WakeDelivery,
        WakeDelivery.of({
          deliver: (input) =>
            Effect.gen(function* () {
              yield* Queue.offer(rig.attempts, input);
              const failures = yield* Ref.get(rig.failures);
              if (failures > 0) {
                yield* Ref.set(rig.failures, failures - 1);
                return yield* new WakeDeliveryError({ detail: "the thread is busy" });
              }
              yield* Queue.offer(rig.sent, input);
            }),
          queued: () => Ref.get(rig.queued),
          withdraw: (_threadId, runId) => Ref.update(rig.withdrawn, (runs) => [...runs, runId]),
        }),
      ),
    );
  }),
);

const infra = Layer.mergeAll(doubles, CoordinatorStore.layer).pipe(
  Layer.provideMerge(rigLayer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const testLayer = schedulerLayer.pipe(Layer.provideMerge(infra));

const item = (overrides: Partial<WakeItem> = {}): WakeItem => ({
  ruleId: "deadline-passed",
  threadId: worker,
  threadTitle: "Fix the sidebar",
  fact: { kind: "deadline", text: "review was due" },
  source: "status-tool",
  observedAt: at(0),
  count: 1,
  ...overrides,
});
const deadline = item();
const idle = item({
  ruleId: "idle-nothing-to-wait-on",
  threadId: docs,
  threadTitle: "Write the docs",
  fact: { kind: "idle", text: "idle with nothing to wait on" },
  source: "rucode-events",
});
const drift = item({
  ruleId: "routing-drift",
  threadId: null,
  threadTitle: null,
  fact: { kind: "model-mix", text: "Codex took 20% against a 50% target" },
  source: "usage-pricing",
});
const failed = item({
  ruleId: "thread-failed",
  threadId: docs,
  threadTitle: "Write the docs",
  fact: { kind: "run-failed", text: "its run failed" },
  source: "rucode-events",
});
const question = item({
  ruleId: "thread-asks-question",
  fact: { kind: "question", text: "is waiting for an answer" },
  source: "rucode-events",
});

const messageOf = (text: string) =>
  item({
    ruleId: "agent-message",
    fact: { kind: "agent-message", text: "sent a message" },
    message: {
      senderThreadId: worker,
      senderTitle: "Fix the sidebar",
      environmentLabel: "local",
      text,
    },
  });

const DEADLINE_LINE = "- Fix the sidebar: review was due [deadline-passed; status-tool at 10:30Z]";
const IDLE_LINE =
  "- Write the docs: idle with nothing to wait on [idle-nothing-to-wait-on; rucode-events at 10:30Z]";
const DRIFT_LINE =
  "- host: Codex took 20% against a 50% target [routing-drift; usage-pricing at 10:30Z]";
const FAILED_LINE = "- Write the docs: its run failed [thread-failed; rucode-events at 10:30Z]";
const QUESTION_LINE =
  "- Fix the sidebar: is waiting for an answer [thread-asks-question; rucode-events at 10:30Z]";

const begin = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  const scheduler = yield* WakeScheduler;
  yield* scheduler.start();
  return { scheduler, rig: yield* Rig };
});

const expectSent = (sent: Sent, wakeId: string, lines: ReadonlyArray<string>) => {
  assert.deepStrictEqual(sent, {
    threadId: coordinator,
    messageId: MessageId.make(`message:coordinator-wake:${wakeId}`),
    text: lines.join("\n"),
  });
};

const asksBy = (kind: "status-needs" | "question", text: string, seconds: number) =>
  item({
    ruleId: "thread-asks-question",
    fact: { kind, text },
    question: { text },
    source: kind === "status-needs" ? "status-tool" : "rucode-events",
    observedAt: at(seconds),
  });
const answeredAt = (seconds: number) => ({
  threadId: worker,
  sentAt: Date.parse(at(seconds)),
  turns: [Date.parse(at(-60)), Date.parse(at(seconds + 1))],
  pendingCard: false,
});

describe("answered questions", () => {
  const shown = asksBy("status-needs", "may I read the slow list, read only?", 0);
  const changed = (seconds: number) =>
    asksBy("status-needs", "may I delete the old profiles?", seconds);

  it.effect.each([0, 1, 2])(
    "quiets only the shown question, in its own words, with %i wakes queued",
    (queuedWakes) =>
      Effect.gen(function* () {
        const { scheduler, rig } = yield* begin;
        const deliver = Effect.fnUntraced(function* (next: WakeItem) {
          yield* scheduler.enqueue(next, true);
          yield* TestClock.adjust("16 seconds");
          return yield* Queue.take(rig.sent);
        });
        yield* deliver(shown);
        const queued = new Map<MessageId, RunId>();
        const waiting = [{ ...shown, observedAt: at(6) }, changed(12)];
        for (const [index, next] of waiting.slice(0, queuedWakes).entries()) {
          queued.set((yield* deliver(next)).messageId, RunId.make(`run:${index}`));
          yield* Ref.set(rig.queued, new Map(queued));
        }
        const otherWords = asksBy("question", "Shall I read the slow list?", 20);
        const message = messageOf("may I profile it after 20:40? The import is done.");
        yield* scheduler.enqueue(changed(22), false);
        yield* scheduler.enqueue(otherWords, false);
        yield* scheduler.enqueue(message, false);

        const endsNeed = yield* scheduler.closeQuestions(answeredAt(45));

        assert.deepStrictEqual(yield* scheduler.pending, [changed(22), otherWords, message]);
        assert.deepStrictEqual(
          yield* Ref.get(rig.withdrawn),
          queuedWakes === 0 ? [] : [RunId.make("run:0")],
        );
        assert.isTrue(endsNeed(Date.parse(at(0))));
        assert.isFalse(endsNeed(Date.parse(at(22))));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("drops an unsent repeat in the same words, unless a later turn asked it", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(shown, true);
      yield* TestClock.adjust("16 seconds");
      yield* Queue.take(rig.sent);
      const repeat = { ...shown, observedAt: at(30) };

      yield* scheduler.enqueue(repeat, false);
      yield* scheduler.closeQuestions({
        ...answeredAt(45),
        turns: [Date.parse(at(-60)), Date.parse(at(20))],
      });
      assert.deepStrictEqual(yield* scheduler.pending, [repeat]);

      yield* scheduler.closeQuestions(answeredAt(45));
      assert.deepStrictEqual(yield* scheduler.pending, []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("pacing a batch to the cache window", () => {
  it.effect("keeps a planned wake pending while stopping or stopped, then delivers it once", () =>
    Effect.gen(function* () {
      const allowed = yield* Ref.make(true);
      const gate = Layer.mock(StopSwitch)({
        mayStart: Ref.get(allowed).pipe(
          Effect.map((on) => (on ? { allowed: true } : { allowed: false, reason: "off" })),
        ),
      });
      yield* Effect.gen(function* () {
        const { scheduler, rig } = yield* begin;
        yield* scheduler.enqueue(deadline, true);
        yield* Ref.set(allowed, false);
        yield* TestClock.adjust("16 seconds");
        yield* scheduler.enqueue(idle, true);
        yield* TestClock.adjust("1 minute");
        assert.isNull(yield* scheduler.nextBatchAt);
        assert.strictEqual(yield* Queue.size(rig.attempts), 0);
        assert.lengthOf(yield* scheduler.pending, 2);
        yield* Ref.set(allowed, true);
        yield* scheduler.replan;
        yield* Queue.take(rig.sent);
        assert.strictEqual(yield* Queue.size(rig.attempts), 1);
      }).pipe(Effect.provide(testLayer.pipe(Layer.provide(gate))));
    }),
  );
  it.effect("with a one-hour window, batch fires go out together 60 s before it lapses", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* scheduler.enqueue(idle, false);
      yield* scheduler.enqueue(drift, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(40 * 60 - 60));

      yield* TestClock.adjust("2339 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("1 second");
      const sent = yield* Queue.take(rig.sent);

      const wake = yield* scheduler.lastWake;
      assert.isNotNull(wake);
      assert.match(wake!.id, /^wake_.+/);
      expectSent(sent, wake!.id, [
        "RuCode coordinator wake: 3 items since 10:30Z (cache-window)",
        DEADLINE_LINE,
        IDLE_LINE,
        DRIFT_LINE,
      ]);
      assert.deepStrictEqual(wake, {
        id: wake!.id,
        createdAt: at(39 * 60),
        since: at(0),
        reason: "cache-window",
        items: [deadline, idle, drift],
        text: sent.text,
        messageId: sent.messageId,
      });
      assert.deepStrictEqual(yield* scheduler.listWakes(10), [wake!]);
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(yield* scheduler.nextBatchAt, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("with a five-minute window, the batch goes out 30 s before it lapses", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* Ref.set(rig.window, window(300, 4 * 60));
      yield* scheduler.enqueue(deadline, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(4 * 60 - 30));

      yield* TestClock.adjust("209 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("1 second");
      const sent = yield* Queue.take(rig.sent);
      const wake = yield* scheduler.lastWake;
      expectSent(sent, wake!.id, [
        "RuCode coordinator wake: 1 items since 10:30Z (cache-window)",
        DEADLINE_LINE,
      ]);
      assert.strictEqual(wake!.createdAt, at(3 * 60 + 30));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a turn that renews the cache does not move a batch past its first planned time", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(40 * 60 - 60));

      yield* TestClock.adjust("35 minutes");
      yield* Ref.set(rig.window, window(3600, 35 * 60 + 3600));
      yield* scheduler.enqueue(idle, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(40 * 60 - 60));
      yield* TestClock.adjust("4 minutes");
      yield* Queue.take(rig.sent);
      assert.deepStrictEqual((yield* scheduler.lastWake)!.items, [deadline, idle]);

      yield* scheduler.enqueue(drift, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(35 * 60 + 3600 - 60));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("what does not fit a wake keeps the planned time when the cache was renewed", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      const messages = Array.from({ length: 5 }, (_, index) => messageOf(`${index}`.repeat(4000)));
      for (const message of messages) yield* scheduler.enqueue(message, false);
      yield* TestClock.adjust("35 minutes");
      yield* Ref.set(rig.window, window(3600, 35 * 60 + 3600));
      yield* TestClock.adjust("4 minutes");
      yield* Queue.take(rig.sent);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* scheduler.pending, []);
      const wakes = yield* scheduler.listWakes(5);
      assert.deepStrictEqual(
        wakes.map(({ createdAt }) => createdAt),
        [at(39 * 60), at(39 * 60)],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a snoozed message does not set the time of what joins it", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const snooze = (snoozedUntil: string) =>
        store.putRecord({
          kind: "rule-state",
          id: "agent-message",
          status: "active",
          threadId: null,
          createdAt: at(0),
          updatedAt: at(0),
          body: {
            id: "agent-message",
            effect: "batch",
            defaultEffect: "batch",
            snoozedUntil,
            lastFiredAt: null,
          },
        });
      yield* scheduler.enqueue(messageOf("before the snooze"), false);
      yield* snooze(at(8 * 3600));
      yield* scheduler.enqueue(messageOf("after the snooze"), false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(8 * 3600));

      yield* TestClock.adjust("110 minutes");
      yield* Ref.set(rig.window, window(3600, 110 * 60 + 3600));
      yield* scheduler.replan;
      assert.strictEqual(yield* scheduler.nextBatchAt, at(8 * 3600));
      yield* scheduler.enqueue(deadline, false);
      assert.strictEqual(yield* scheduler.nextBatchAt, at(110 * 60 + 3600 - 60));
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("urgent fires within 15 s go out in one message, with the whole batch", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* scheduler.enqueue(idle, false);
      yield* scheduler.enqueue(drift, false);
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("3 seconds");
      yield* scheduler.enqueue(question, true);
      yield* TestClock.adjust("11999 millis");
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);
      yield* TestClock.adjust("1 millis");
      const sent = yield* Queue.take(rig.sent);
      const wake = yield* scheduler.lastWake;
      expectSent(sent, wake!.id, [
        "RuCode coordinator wake: 5 items since 10:30Z (urgent)",
        DEADLINE_LINE,
        IDLE_LINE,
        DRIFT_LINE,
        FAILED_LINE,
        QUESTION_LINE,
      ]);
      assert.strictEqual(wake!.createdAt, at(15));

      yield* TestClock.adjust("2 hours");
      assert.strictEqual(yield* Queue.size(rig.attempts), 1);
      assert.strictEqual((yield* scheduler.listWakes(10)).length, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("groups a status question and closing reply nine seconds later into one wake", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(asksBy("status-needs", "Can I inspect the report?", 0), true);
      yield* TestClock.adjust("9 seconds");
      yield* scheduler.enqueue(asksBy("question", "Can I inspect the report?", 9), true);
      yield* TestClock.adjust("6 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 1);
      const wake = yield* Queue.take(rig.sent);
      assert.include(wake.text, "Can I inspect the report?");
      const recorded = yield* scheduler.listWakes(10);
      assert.lengthOf(recorded, 1);
      assert.strictEqual(recorded[0]!.items[0]!.count, 2);
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(yield* Queue.size(rig.attempts), 1);
      assert.lengthOf(yield* scheduler.listWakes(10), 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an empty batch never wakes the coordinator", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* TestClock.adjust("3 hours");
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);
      assert.strictEqual(yield* scheduler.nextBatchAt, null);
      assert.deepStrictEqual(yield* scheduler.listWakes(10), []);
      assert.strictEqual(yield* scheduler.lastWake, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a passed wait starts no wake and joins the next one", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      const passed: WakeItem = {
        ...deadline,
        fact: { kind: "wait-end", text: "its wait passed" },
      };
      yield* scheduler.enqueue(passed, false);
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(yield* scheduler.nextBatchAt, null);
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);

      yield* scheduler.enqueue(deadline, true);
      yield* TestClock.adjust("15 seconds");
      assert.include((yield* Queue.take(rig.attempts)).text, "its wait passed");
      assert.deepStrictEqual(yield* scheduler.pending, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("two fires of one rule on one thread wait as one item and go out with a count", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* TestClock.adjust("1 minute");
      const later = { ...deadline, observedAt: at(60) };
      yield* scheduler.enqueue(later, false);
      assert.deepStrictEqual(yield* scheduler.pending, [{ ...later, count: 2 }]);

      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("15 seconds");
      const sent = yield* Queue.take(rig.sent);
      expectSent(sent, (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 2 items since 10:30Z (urgent)",
        "- Fix the sidebar: review was due (2 times) [deadline-passed; status-tool at 10:31Z]",
        FAILED_LINE,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("holding wakes while the person is chatting with the coordinator", () => {
  let spokeAt: number | null = null;
  let snoozedUntil: number | null = null;
  const chattingLayer = schedulerLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        infra,
        Layer.succeed(PersonActivity, {
          lastMessageAt: () => Effect.sync(() => spokeAt),
          snoozedUntil: () => Effect.sync(() => snoozedUntil),
        }),
      ),
    ),
  );
  beforeEach(() => {
    spokeAt = null;
    snoozedUntil = null;
  });
  const speakAt = (seconds: number) => {
    spokeAt = START + seconds * 1000;
  };

  it.effect("the person's message takes the queue along; what comes later waits for quiet", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* TestClock.adjust("36 minutes");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      speakAt(36 * 60);
      yield* scheduler.replan;
      const first = yield* Queue.take(rig.sent);
      expectSent(first, (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 1 items since 10:30Z (cache-window)",
        DEADLINE_LINE,
      ]);
      assert.deepStrictEqual(yield* scheduler.pending, []);

      yield* TestClock.adjust("1 second");
      yield* scheduler.enqueue(idle, false);
      yield* TestClock.adjust("298 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("1 second");
      expectSent(yield* Queue.take(rig.sent), (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 1 items since 11:06Z (cache-window)",
        IDLE_LINE,
      ]);
    }).pipe(Effect.provide(chattingLayer)),
  );

  it.effect("an idle alert waiting in the batch is dropped once its chat is snoozed", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* scheduler.enqueue(idle, false);
      snoozedUntil = START + 24 * 3600 * 1000;
      yield* TestClock.adjust("40 minutes");
      expectSent(yield* Queue.take(rig.sent), (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 1 items since 10:30Z (cache-window)",
        DEADLINE_LINE,
      ]);

      yield* scheduler.enqueue(idle, false);
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      assert.deepStrictEqual(yield* scheduler.pending, []);
    }).pipe(Effect.provide(chattingLayer)),
  );

  it.effect("a restart after a failed delivery does not bring a dropped idle alert back", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(deadline, false);
      yield* scheduler.enqueue(idle, false);
      snoozedUntil = START + 24 * 3600 * 1000;
      yield* Ref.set(rig.failures, 100);
      yield* TestClock.adjust("40 minutes");
      yield* Queue.take(rig.attempts);
      const store = yield* CoordinatorStore.CoordinatorStore;
      const saved = yield* store.getRecord("wake", WakeId.make("wake_pending"));
      assert.deepStrictEqual(Option.getOrThrow(saved).body.items, [deadline]);
    }).pipe(Effect.provide(chattingLayer)),
  );

  it.effect("an urgent batch waits for quiet too, unless the person writes again", () =>
    Effect.gen(function* () {
      speakAt(-60);
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("239 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      speakAt(239);
      yield* scheduler.replan;
      expectSent(yield* Queue.take(rig.sent), (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 1 items since 10:30Z (urgent)",
        FAILED_LINE,
      ]);
    }).pipe(Effect.provide(chattingLayer)),
  );

  it.effect("the person's message takes an urgent item along without the 5 s wait", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      speakAt(2);
      yield* scheduler.replan;
      yield* Queue.take(rig.sent);
      assert.strictEqual((yield* scheduler.lastWake)!.createdAt, at(2));
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Queue.size(rig.attempts), 1);
    }).pipe(Effect.provide(chattingLayer)),
  );
});

describe("delivering a digest", () => {
  it.effect("names every item over as many wakes as it takes, a person's decisions first", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      const decisions = Array.from({ length: 12 }, (_, index) =>
        item({
          ruleId: "decision-opened",
          fact: { kind: "person-decision", text: `pick-${index}: ${"scope ".repeat(20)}` },
          source: "dispatch-feed",
        }),
      );
      for (const next of [question, ...decisions]) yield* scheduler.enqueue(next, true);
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("2 hours");
      const sent = yield* Queue.clear(rig.sent);
      const recorded = yield* scheduler.listWakes(20);
      const wakes = sent.map(({ messageId }) =>
        recorded.find((wake) => wake.messageId === messageId)!,
      );
      assert.strictEqual(yield* Queue.size(rig.attempts), sent.length);
      assert.isAtMost(sent.length, 3);
      assert.deepStrictEqual(
        sent.map(({ text }) => text.match(/pick-\d+|is waiting for an answer/g)?.length),
        wakes.map(({ items }) => items.length),
      );
      assert.deepStrictEqual(
        wakes.flatMap(({ items }) => items),
        [...decisions, question],
      );
      assert.deepStrictEqual(yield* scheduler.pending, []);
      assert.strictEqual(wakes.at(-1)!.createdAt, at(15));
      assert.strictEqual(wakes.at(-1)!.since, at(0));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("persists short messages left over by sender headers and delivers them next", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      const senderThreadId = ThreadId.make(`thread:${"a".repeat(500)}`);
      const messages = Array.from({ length: 32 }, (_, index) =>
        item({
          ruleId: "agent-message",
          threadId: senderThreadId,
          fact: { kind: "agent-message", text: "sent a message" },
          message: {
            senderThreadId,
            senderTitle: "Coordinator worker",
            environmentLabel: "local",
            text: `update-${index};`,
          },
        }),
      );
      for (const message of messages) yield* scheduler.enqueue(message, false);
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("15 seconds");
      const first = yield* Queue.take(rig.sent);
      yield* TestClock.adjust(0);
      const remaining = yield* scheduler.pending;
      assert.isAbove(remaining.length, 0);
      const [firstWake] = yield* scheduler.listWakes(1);
      assert.deepEqual(firstWake?.items, [failed, ...messages.slice(0, -remaining.length)]);
      const store = yield* CoordinatorStore.CoordinatorStore;
      const [persisted] = yield* store.listRecords({ kind: "wake", status: "pending", limit: 1 });
      assert.deepEqual(persisted?.body.items, remaining);
      yield* TestClock.adjust("39 minutes");
      const second = yield* Queue.take(rig.sent);
      yield* TestClock.adjust(0);
      assert.deepEqual((yield* scheduler.listWakes(1))[0]?.items, remaining);
      assert.deepEqual(yield* scheduler.pending, []);
      assert.isAtMost(first.text.length, 16000);
      assert.isAtMost(second.text.length, 16000);
      assert.deepEqual(
        (first.text + second.text).match(/update-\d+;/g),
        messages.map((message) => message.message?.text),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("persists a full 4000-character message and flushes it only once after restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const rig = yield* Rig;
      const body = "a".repeat(4000);
      const message = item({
        ruleId: "agent-message",
        fact: { kind: "agent-message", text: "sent a message" },
        message: {
          senderThreadId: worker,
          senderTitle: "Worker",
          environmentLabel: "local",
          text: body,
        },
      });
      yield* Effect.flatMap(WakeScheduler, (scheduler) => scheduler.enqueue(message, false)).pipe(
        Effect.provide(schedulerLayer),
      );
      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        assert.deepStrictEqual(yield* scheduler.pending, [message]);
        yield* scheduler.start();
        yield* TestClock.adjust("39 minutes");
        const sent = yield* Queue.take(rig.sent);
        assert.equal(sent.text.split(body).length, 2);
        yield* TestClock.adjust("1 hour");
        assert.equal(yield* Queue.size(rig.sent), 0);
        assert.deepEqual((yield* scheduler.listWakes(1))[0]?.items, [message]);
      }).pipe(Effect.provide(schedulerLayer));
    }).pipe(Effect.provide(infra)),
  );

  it.effect("with no coordinator thread set, keeps the batch and delivers nothing", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* Ref.set(rig.coordinator, null);
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);
      assert.deepStrictEqual(yield* scheduler.pending, [failed]);
      assert.strictEqual(yield* scheduler.nextBatchAt, null);

      yield* Ref.set(rig.coordinator, coordinator);
      yield* TestClock.adjust("1 minute");
      const sent = yield* Queue.take(rig.sent);
      expectSent(sent, (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 1 items since 10:30Z (urgent)",
        FAILED_LINE,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a batch fire after a held urgent one leaves the batch urgent", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* Ref.set(rig.coordinator, null);
      yield* scheduler.enqueue(failed, true);
      yield* scheduler.enqueue(deadline, false);
      yield* Ref.set(rig.coordinator, coordinator);
      yield* TestClock.adjust("1 minute");
      const sent = yield* Queue.take(rig.sent);
      expectSent(sent, (yield* scheduler.lastWake)!.id, [
        "RuCode coordinator wake: 2 items since 10:30Z (urgent)",
        FAILED_LINE,
        DEADLINE_LINE,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed delivery keeps its items and sends them with the next urgent flush", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* Ref.set(rig.failures, 1);
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("15 seconds");
      const attempt = yield* Queue.take(rig.attempts);
      assert.strictEqual(
        attempt.text,
        ["RuCode coordinator wake: 1 items since 10:30Z (urgent)", FAILED_LINE].join("\n"),
      );
      assert.deepStrictEqual(yield* scheduler.pending, [failed]);
      assert.deepStrictEqual(yield* scheduler.listWakes(10), []);
      assert.strictEqual(yield* scheduler.lastWake, null);

      yield* scheduler.enqueue(question, true);
      yield* TestClock.adjust("15 seconds");
      const sent = yield* Queue.take(rig.sent);
      const wake = yield* scheduler.lastWake;
      expectSent(sent, wake!.id, [
        "RuCode coordinator wake: 2 items since 10:30Z (urgent)",
        FAILED_LINE,
        QUESTION_LINE,
      ]);
      assert.notStrictEqual(sent.messageId, attempt.messageId);
      assert.deepStrictEqual(yield* scheduler.pending, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed delivery is retried 30 s later even with no new fire", () =>
    Effect.gen(function* () {
      const { scheduler, rig } = yield* begin;
      yield* Ref.set(rig.failures, 1);
      yield* scheduler.enqueue(failed, true);
      yield* TestClock.adjust("15 seconds");
      yield* Queue.take(rig.attempts);

      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(yield* Queue.size(rig.sent), 0);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(rig.sent);
      assert.strictEqual((yield* scheduler.lastWake)!.createdAt, at(45));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a pending batch survives a restart of the scheduler", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const rig = yield* Rig;
      yield* Ref.set(rig.coordinator, null);
      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        yield* scheduler.enqueue(deadline, false);
        yield* scheduler.enqueue(failed, true);
      }).pipe(Effect.provide(schedulerLayer));

      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        assert.deepStrictEqual(yield* scheduler.pending, [deadline, failed]);
        yield* Ref.set(rig.coordinator, coordinator);
        yield* scheduler.start();
        const sent = yield* Queue.take(rig.sent);
        expectSent(sent, (yield* scheduler.lastWake)!.id, [
          "RuCode coordinator wake: 2 items since 10:30Z (urgent)",
          DEADLINE_LINE,
          FAILED_LINE,
        ]);
      }).pipe(Effect.provide(schedulerLayer));
    }).pipe(Effect.provide(infra)),
  );

  it.effect("a dropped batch is not sent, not even after a restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const rig = yield* Rig;
      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        yield* scheduler.enqueue(deadline, false);
        yield* scheduler.enqueue(failed, true);
        yield* scheduler.dropPending;
        assert.deepStrictEqual(yield* scheduler.pending, []);
        assert.strictEqual(yield* scheduler.nextBatchAt, null);
        yield* TestClock.adjust("2 hours");
      }).pipe(Effect.scoped, Effect.provide(schedulerLayer));
      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        assert.deepStrictEqual(yield* scheduler.pending, []);
        yield* TestClock.adjust("2 hours");
      }).pipe(Effect.scoped, Effect.provide(schedulerLayer));
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);
    }).pipe(Effect.provide(infra)),
  );

  it.effect("a restart inside the 15 s an urgent fire waits still sends its wake, once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const rig = yield* Rig;
      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        yield* scheduler.enqueue(failed, true);
        yield* TestClock.adjust("2 seconds");
      }).pipe(Effect.scoped, Effect.provide(schedulerLayer));
      assert.strictEqual(yield* Queue.size(rig.attempts), 0);

      yield* Effect.gen(function* () {
        const scheduler = yield* WakeScheduler;
        yield* scheduler.start();
        yield* TestClock.adjust("15 seconds");
        expectSent(yield* Queue.take(rig.sent), (yield* scheduler.lastWake)!.id, [
          "RuCode coordinator wake: 1 items since 10:30Z (urgent)",
          FAILED_LINE,
        ]);
        yield* TestClock.adjust("2 hours");
        assert.strictEqual(yield* Queue.size(rig.attempts), 1);
      }).pipe(Effect.scoped, Effect.provide(schedulerLayer));
    }).pipe(Effect.provide(infra)),
  );
});

describe("the thread delivery", () => {
  const capture = Effect.gen(function* () {
    const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const failing = yield* Ref.make(false);
    const activeRunId = yield* Ref.make<RunId | null>(null);
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.gen(function* () {
          yield* Queue.offer(commands, command);
          if (yield* Ref.get(failing)) {
            return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              detail: "the store is closed",
            });
          }
          return {} as never;
        }),
      getThreadShell: () =>
        Effect.map(
          Ref.get(activeRunId),
          (runId) => ({ activeRunId: runId }) as unknown as OrchestrationV2ThreadShell,
        ),
    });
    return { commands, failing, activeRunId, layer: deliveryLayer.pipe(Layer.provide(threads)) };
  });

  it.effect("queues one server-created message after any active turn", () =>
    Effect.gen(function* () {
      const { commands, layer } = yield* capture;
      const messageId = MessageId.make("message:coordinator-wake:wake_1");
      yield* Effect.flatMap(WakeDelivery, (delivery) =>
        delivery.deliver({ threadId: coordinator, messageId, text: "digest" }),
      ).pipe(Effect.provide(layer), Effect.exit);
      assert.deepStrictEqual(yield* Queue.take(commands), {
        type: "message.dispatch",
        commandId: CommandId.make("coordinator-wake:message:coordinator-wake:wake_1"),
        threadId: coordinator,
        messageId,
        text: "digest",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      } satisfies OrchestrationV2ServerCommand);
    }),
  );

  it.effect("puts a stopped-chat wake into the turn that is running, and queues it otherwise", () =>
    Effect.gen(function* () {
      const { commands, failing, activeRunId, layer } = yield* capture;
      const deliver = Effect.flatMap(WakeDelivery, (delivery) =>
        delivery.deliver({
          threadId: coordinator,
          messageId: MessageId.make("message:coordinator-wake:wake_3"),
          text: "digest",
          intoTurn: true,
        }),
      ).pipe(Effect.provide(layer), Effect.exit);
      const modes = Effect.map(Queue.clear(commands), (sent) =>
        sent.map((command) => (command.type === "message.dispatch" ? command.dispatchMode : null)),
      );
      const steer = { type: "steer_active", targetRunId: RunId.make("run:busy") } as const;
      const queue = { type: "queue_after_active" } as const;

      yield* deliver;
      assert.deepStrictEqual(yield* modes, [queue]);
      yield* Ref.set(activeRunId, RunId.make("run:busy"));
      yield* deliver;
      assert.deepStrictEqual(yield* modes, [steer]);
      yield* Ref.set(failing, true);
      yield* deliver;
      assert.deepStrictEqual(yield* modes, [steer, queue]);
    }),
  );

  it.effect("reports a refused dispatch as a delivery failure", () =>
    Effect.gen(function* () {
      const { failing, layer } = yield* capture;
      yield* Ref.set(failing, true);
      const result = yield* Effect.flatMap(WakeDelivery, (delivery) =>
        delivery.deliver({
          threadId: coordinator,
          messageId: MessageId.make("message:coordinator-wake:wake_2"),
          text: "digest",
        }),
      ).pipe(Effect.provide(layer), Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "WakeDeliveryError");
      }
    }),
  );
});

const BUSY_STATES = [
  { state: "idle", busy: false, queued: 0 },
  { state: "in a running turn", busy: true, queued: 0 },
  { state: "with one message queued", busy: true, queued: 1 },
  { state: "with two messages queued", busy: true, queued: 2 },
] as const;

it.effect.each(BUSY_STATES.flatMap((row) => [false, true].map((due) => ({ ...row, due }))))(
  "a coordinator $state takes a stopped-chat alert and a wake, fresh start due: $due",
  ({ busy, queued, due }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pending = yield* Ref.make(false);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const release = yield* Deferred.make<void>();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      } as const;
      const layer = makeScheduledTaskServiceLayer({
        sql,
        adapters: [
          makeCapturingCodexAdapter(turns, {
            response: "ok",
            modelSelection,
            holdTurn: Deferred.await(release),
          }),
        ],
      });

      yield* Effect.gen(function* () {
        const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:coordinator"),
              type: "thread.created",
              threadId: coordinator,
              occurredAt: now,
              payload: makeThread(coordinator, now, { modelSelection }),
            },
          ],
        });
        const send = (text: string, intoTurn = false) =>
          Effect.flatMap(WakeDelivery, (delivery) =>
            delivery.deliver({
              threadId: coordinator,
              messageId: MessageId.make(`message:coordinator-wake:${text}`),
              text,
              ...(intoTurn ? { intoTurn: true as const } : {}),
            }),
          ).pipe(Effect.provide(deliveryLayer));

        if (busy) {
          yield* send("running");
          yield* effectWorker.drain();
          yield* threads
            .streamStoredEventsFrom({
              threadId: coordinator,
              afterSequence: 0,
              eventType: "provider-turn.updated",
            })
            .pipe(Stream.runHead);
        }
        for (let index = 0; index < queued; index++) yield* send(`queued-${index}`);
        yield* Ref.set(pending, due);
        yield* send("stopped", true);
        yield* send("wake");
        yield* Deferred.succeed(release, undefined);

        // The alert joins the running turn unless a fresh start has to come first.
        const steered = busy && !due;
        const expected = (busy ? 1 : 0) + queued + (steered ? 1 : 2);
        yield* effectWorker.drain();
        yield* threads.streamStoredEventsFrom({ threadId: coordinator, afterSequence: 0 }).pipe(
          Stream.mapEffect(() =>
            effectWorker
              .drain()
              .pipe(Effect.andThen(threads.getThreadRecords(coordinator, ["runs"]))),
          ),
          Stream.filter(({ runs }) => runs.every((run) => run.status === "completed")),
          Stream.runHead,
        );

        const { runs, messages } = yield* threads.getThreadRecords(coordinator, [
          "runs",
          "messages",
        ]);
        const runOf = (text: string) => messages.find((message) => message.text === text)?.runId;
        assert.strictEqual(runOf("stopped") === runOf("running") && busy, steered);
        assert.strictEqual(runs.length, expected);
        const texts = (yield* Ref.get(turns)).map(({ text }) => text);
        // The first turn after the one already running reads the handover, and no other does.
        assert.deepStrictEqual(
          texts.flatMap((text, index) => (text.startsWith("HANDOVER") ? [index] : [])),
          due ? [busy ? 1 : 0] : [],
        );
        assert.strictEqual(runs.filter((run) => run.handover === true).length, due ? 1 : 0);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(CoordinatorFreshStart.CoordinatorFreshStart, {
          claim: () => Ref.get(pending),
          pending: () => Ref.get(pending),
          text: () => Ref.set(pending, false).pipe(Effect.as("HANDOVER")),
          sentMidTurn: () => Effect.succeed(false),
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.layer(NodeServices.layer)("the cache window source", (it) => {
  const SESSION = "6e67a33e-c729-44db-9a4b-1d3d611dd8df";
  const providerThreadId = ProviderThreadId.make("provider-thread:coordinator");

  const sourceFor = (
    driver: string,
    claudeHome: string,
    account: { readonly instanceId: string; readonly homePath: string } | null = null,
  ) =>
    cacheWindowLayer.pipe(
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            threadId === coordinator
              ? Effect.succeed({
                  activeProviderThreadId: providerThreadId,
                } as unknown as OrchestrationV2ThreadShell)
              : Effect.die(`shell read for ${threadId}`),
          getThreadRecords: (threadId, fields) =>
            threadId === coordinator && fields.join() === "providerThreads"
              ? Effect.succeed({
                  providerThreads: [
                    {
                      id: providerThreadId,
                      driver: ProviderDriverKind.make(driver),
                      providerInstanceId: ProviderInstanceId.make(account?.instanceId ?? driver),
                      nativeThreadRef: { nativeId: SESSION },
                    },
                  ],
                } as never)
              : Effect.die(`records read for ${threadId}`),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest(
          account === null
            ? {}
            : {
                providerInstances: {
                  [ProviderInstanceId.make(account.instanceId)]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: account.homePath },
                  },
                },
              },
        ),
      ),
      Layer.provide(Layer.succeed(HostProcess.Environment, { CLAUDE_CONFIG_DIR: claudeHome })),
    );

  const writeSession = Effect.fnUntraced(function* (claudeHome: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(claudeHome, "projects", "rucode");
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(
      path.join(dir, `${SESSION}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-13T10:10:00.000Z",
        message: { usage: { cache_creation: { ephemeral_1h_input_tokens: 500 } } },
      })}\n`,
    );
  });

  it.effect("reads the coordinator's own Claude session file under CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fs = yield* FileSystem.FileSystem;
      const claudeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-claude-" });
      yield* writeSession(claudeHome);
      const fact = yield* Effect.flatMap(CacheWindowSource, (source) =>
        source.read(coordinator),
      ).pipe(Effect.provide(sourceFor("claudeAgent", claudeHome)));
      assert.deepStrictEqual(fact, {
        value: {
          windowSeconds: 3600,
          lastModelCallAt: "2026-12-13T10:10:00.000Z",
          lapsesAt: "2026-12-13T11:10:00.000Z",
        },
        source: "session-file",
        observedAt: at(0),
        budgetSeconds: 6 * 3600,
      });
    }),
  );

  it.effect("assumes a five-minute window for a coordinator on another provider", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fact = yield* Effect.flatMap(CacheWindowSource, (source) =>
        source.read(coordinator),
      ).pipe(Effect.provide(sourceFor("codex", "/nonexistent")));
      assert.deepStrictEqual(fact, {
        value: { windowSeconds: 300, lastModelCallAt: null, lapsesAt: null },
        source: "assumed",
        observedAt: at(0),
        budgetSeconds: 6 * 3600,
      });
    }),
  );

  it.effect("keeps a routine message waiting on an account with its own Claude folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const serverHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-claude-" });
      const accountHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-account-" });
      yield* writeSession(accountHome);
      const source = sourceFor("claudeAgent", serverHome, {
        instanceId: "claude_second",
        homePath: accountHome,
      });

      yield* Effect.gen(function* () {
        const { scheduler, rig } = yield* begin;
        yield* scheduler.enqueue(messageOf("The build is done."), false);
        assert.deepStrictEqual((yield* scheduler.cacheWindow)?.value, {
          windowSeconds: 3600,
          lastModelCallAt: "2026-12-13T10:10:00.000Z",
          lapsesAt: "2026-12-13T11:10:00.000Z",
        });
        assert.strictEqual(yield* scheduler.nextBatchAt, "2026-12-13T11:09:00.000Z");
        assert.strictEqual(yield* Queue.size(rig.attempts), 0);
      }).pipe(
        Effect.provide(schedulerLayer.pipe(Layer.provide(source), Layer.provideMerge(infra))),
      );
    }),
  );

  it.effect("assumes a five-minute window when the account's folder has no session file", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fs = yield* FileSystem.FileSystem;
      const serverHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-claude-" });
      const accountHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wake-account-" });
      const source = sourceFor("claudeAgent", serverHome, {
        instanceId: "claude_second",
        homePath: accountHome,
      });
      const fact = yield* Effect.flatMap(CacheWindowSource, (windows) =>
        windows.read(coordinator),
      ).pipe(Effect.provide(source));
      assert.strictEqual(fact.source, "assumed");
      assert.strictEqual(fact.value?.windowSeconds, 300);
    }),
  );
});
