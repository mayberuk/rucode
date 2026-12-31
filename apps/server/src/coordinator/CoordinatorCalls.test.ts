import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  type CallDecision,
  type RaiseCallParameters,
  type CoordinatorCall,
} from "@t3tools/contracts/coordinator";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorCalls, layer as callsLayer, type CallChange } from "./CoordinatorCalls.ts";
import { CoordinatorGrant, layer as grantLayer } from "./CoordinatorGrant.ts";
import { decodeAnswer, noLinkedEnvironments, OWN_ENVIRONMENT } from "./CoordinatorGrant.testkit.ts";
import { DispatchFeedIngest } from "./DispatchFeedIngest.ts";
import { StandingOrders } from "./StandingOrders.ts";
import * as Rules from "./WakeRules.ts";
import { WakeScheduler } from "./WakeScheduler.ts";
import { layer as registryLayer } from "./CoordinatorRegistry.ts";

// Half past ten UTC is local midnight in no timezone, so a minute later is the same local day.
const MAIN_CHECKOUT = "/work/main-checkout";
const START = "2026-12-13T10:30:00.000Z";
const worker = ThreadId.make("thread:worker");
const person = { kind: "person" } as const;
const asThread = { kind: "thread", threadId: worker } as const;

const platform = ServerSettings.ServerSettingsService.layerTest().pipe(
  Layer.provideMerge(ServerConfig.layerTest(MAIN_CHECKOUT, { prefix: "coordinator-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const infra = Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(platform),
);
const testLayer = callsLayer.pipe(
  Layer.provideMerge(
    grantLayer.pipe(Layer.provideMerge(registryLayer.pipe(Layer.provideMerge(infra)))),
  ),
  Layer.provide(noLinkedEnvironments),
);

const unavailable = Effect.succeed({
  value: null,
  source: "assumed" as const,
  observedAt: START,
  budgetSeconds: null,
});
const withRules = Rules.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(DispatchFeedIngest)({ changes: Stream.empty }),
      Layer.mock(StandingOrders)({ watches: Effect.succeed([]) }),
      Layer.mock(WakeScheduler)({
        enqueueByRule: (_item, recordFire) => Effect.asVoid(recordFire),
      }),
      Layer.mock(Rules.WakeInputs)({
        thread: () => Effect.succeed(null),
        flags: Effect.succeed(null),
        machine: unavailable,
        modelMix: unavailable,
      }),
    ),
  ),
  Layer.provideMerge(testLayer),
);

const source = {
  kind: "repo",
  ref: "docs/internals/01_architecture.md",
  label: "Architecture doc",
} as const;
const IN_GRANT = {
  action: "merge",
  repository: "github.com/mayberuk/rucode",
  pullRequest: 7,
} as const;
const OUTSIDE_GRANT = {
  action: "merge",
  repository: "github.com/elsewhere/repo",
  pullRequest: 7,
} as const;

const outside = {
  grantRequest: null,
  outsideGrantReason: "The repository is outside the grant.",
  question: "Merge the external docs now?",
} as const;

const draft = (overrides: Partial<RaiseCallParameters> = {}): RaiseCallParameters => ({
  threadId: worker,
  class: "direction",
  question: "Merge the grant docs now?",
  options: [
    { key: "merge", label: "Merge now" },
    { key: "wait", label: "Wait for review" },
  ],
  recommended: "merge",
  why: [
    { text: "Every check is green.", source },
    { text: "Only documentation changes.", source },
  ],
  rejected: [{ option: "wait", text: "Nothing is left to review." }],
  reverse: {
    reversible: true,
    how: "Revert the merge commit.",
    cost: "One extra commit",
    undoEstimate: "2 min",
  },
  evidence: [],
  evidenceNote: "none",
  comparison: null,
  dispatchDecision: null,
  grantRequest: IN_GRANT,
  ...overrides,
});

const begin = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  return { calls: yield* CoordinatorCalls, grant: yield* CoordinatorGrant };
});

const raised = (calls: CoordinatorCalls["Service"], overrides: Partial<RaiseCallParameters> = {}) =>
  Effect.map(calls.raise(asThread, draft(overrides)), ({ call }) => call);

const failureOf = <A, E extends { readonly reason: string }>(result: Result.Result<A, E>) =>
  Result.isFailure(result) ? result.failure.reason : "succeeded";

const watchActed = (calls: CoordinatorCalls["Service"]) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<CallChange>();
    yield* Stream.runForEach(calls.changes, (change) =>
      change.kind === "person-acted-on-call" ? Queue.offer(queue, change) : Effect.void,
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    return queue;
  });

it.effect("hands a new question to Chief once, and keeps it answerable when handed back", () =>
  Effect.gen(function* () {
    const { calls } = yield* begin;
    const sent: string[] = [];
    calls.routeQuestions((call) => {
      sent.push(call.question);
      return calls.setWaitingForChief(call.id, true).pipe(Effect.orDie);
    });
    const call = yield* raised(calls, outside);
    assert.strictEqual(call.waitsForChief, true);
    assert.strictEqual((yield* raised(calls, outside)).waitsForChief, true);
    assert.deepStrictEqual(sent, [outside.question]);
    yield* calls.setWaitingForChief(call.id, false);
    assert.strictEqual((yield* calls.open)[0]?.waitsForChief, false);
    assert.strictEqual(
      (yield* calls.decide(person, call.id, { action: "approve", option: "wait" })).chosen,
      "wait",
    );
  }).pipe(Effect.provide(testLayer)),
);

const approveMerge: CallDecision = { action: "approve", option: "merge" };

const FIRST = EnvironmentId.make("environment-first");
const SECOND = EnvironmentId.make("environment-second");
// Both report nothing but failure, so every card about them waits for the person.
const linkedTwice = callsLayer.pipe(
  Layer.provideMerge(
    grantLayer.pipe(Layer.provideMerge(registryLayer.pipe(Layer.provideMerge(infra)))),
  ),
  Layer.provide(
    Layer.mock(PeerLinks)({
      get: (environmentId) =>
        Effect.succeed(
          environmentId === FIRST ? Option.some({ label: "Second login" } as never) : Option.none(),
        ),
    }),
  ),
  Layer.provide(noLinkedEnvironments),
);
const restartDraft = (environmentId?: EnvironmentId, question = "Restart RuCode now?") =>
  draft({
    question,
    grantRequest: {
      action: "restart-rucode",
      ...(environmentId === undefined ? {} : { environmentId }),
    },
  });

describe("restart cards", () => {
  it.effect("never merge across environments, and say which one they are about", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const raise = (input: RaiseCallParameters) => calls.raise(person, input);
      const first = yield* raise(restartDraft(FIRST));
      const second = yield* raise(restartDraft(SECOND));
      assert.isFalse(second.merged);
      assert.strictEqual(
        first.call.question,
        "Restart RuCode now? (restarts Second login: environment-first)",
      );
      assert.strictEqual(
        second.call.question,
        "Restart RuCode now? (restarts environment: environment-second)",
      );

      // Copying a card's words for this environment must not land on that card.
      const own = yield* raise(restartDraft(undefined, first.call.question));
      assert.isFalse(own.merged);

      const again = yield* raise(restartDraft(FIRST));
      assert.isTrue(again.merged);
      assert.strictEqual(again.call.id, first.call.id);
      assert.strictEqual((yield* calls.open).length, 3);
    }).pipe(Effect.provide(linkedTwice)),
  );

  it.effect("keeps naming this environment the same as naming none", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const unnamed = yield* calls.raise(person, restartDraft());
      const named = yield* calls.raise(person, restartDraft(OWN_ENVIRONMENT));
      assert.isTrue(named.merged);
      assert.strictEqual(named.call.question, unnamed.call.question);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a question with no room left to name the environment", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const error = yield* calls
        .raise(person, restartDraft(FIRST, `Restart${" now".repeat(65)}?`))
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "call_card_invalid");
      assert.deepStrictEqual(yield* calls.open, []);
    }).pipe(Effect.provide(linkedTwice)),
  );
});

describe("raising a call", () => {
  it.effect("asks a named environment before taking the write lock", () => {
    const inTransaction: Array<boolean> = [];
    let blockers: ReadonlyArray<unknown> = [];
    const peers = Layer.effect(
      PeerMcpClient,
      Effect.map(SqlClient.SqlClient, (sql) => ({
        diagnose: () => Effect.die("unused"),
        call: <S extends Schema.Decoder<unknown>>(input: { readonly success: S }) =>
          Effect.serviceOption(sql.transactionService).pipe(
            Effect.tap((open) => Effect.sync(() => inTransaction.push(Option.isSome(open)))),
            Effect.andThen(decodeAnswer(input.success, { cutOff: { blockers, unreadable: [] } })),
          ),
      })),
    );
    const restart = draft({
      grantRequest: {
        action: "restart-rucode",
        environmentId: EnvironmentId.make("environment-other"),
      },
    });
    return Effect.gen(function* () {
      const { calls } = yield* begin;
      assert.strictEqual((yield* calls.raise(person, restart)).call.status, "to-review");
      blockers = [{ kind: "turn", threadId: null, title: null }];
      const busy = yield* calls.raise(person, { ...restart, question: "Restart it again?" });
      assert.strictEqual(busy.call.status, "waits-for-you");
      assert.deepStrictEqual(inTransaction, [false, false]);
    }).pipe(
      Effect.provide(
        callsLayer.pipe(
          Layer.provideMerge(
            grantLayer.pipe(Layer.provideMerge(registryLayer.pipe(Layer.provideMerge(infra)))),
          ),
          Layer.provide(peers.pipe(Layer.provide(infra))),
          Layer.provide(noLinkedEnvironments),
        ),
      ),
    );
  });

  it.effect(
    "acts at once on a reversible direction call inside the grant and queues it to review",
    () =>
      Effect.gen(function* () {
        const { calls, grant } = yield* begin;
        const { call, mayAct } = yield* calls.raise(asThread, draft());

        assert.strictEqual(call.status, "to-review");
        assert.strictEqual(call.actedAt, START);
        assert.strictEqual(call.chosen, "merge");
        assert.strictEqual(call.reviewedAt, null);
        assert.strictEqual(call.outsideGrant, false);
        assert.strictEqual(call.grantEntryId, "grant_seed-01-merge");
        assert.isTrue(mayAct);
        assert.strictEqual(
          (yield* grant.entries).find((entry) => entry.action === "merge")!.usedToday,
          1,
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("acts on the option the draft chose rather than the recommended one", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const call = yield* raised(calls, { chosen: "wait" });
      assert.strictEqual(call.chosen, "wait");
      assert.strictEqual(call.recommended, "merge");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("holds a reversible call outside the grant for the person, with nothing chosen", () =>
    Effect.gen(function* () {
      const { calls, grant } = yield* begin;
      const { call, mayAct } = yield* calls.raise(
        asThread,
        draft({ grantRequest: OUTSIDE_GRANT, chosen: "merge" }),
      );

      assert.strictEqual(call.status, "waits-for-you");
      assert.strictEqual(call.chosen, null);
      assert.strictEqual(call.actedAt, null);
      assert.strictEqual(call.outsideGrant, true);
      assert.strictEqual(call.grantEntryId, null);
      assert.isFalse(mayAct);
      assert.isTrue((yield* grant.entries).every((entry) => entry.usedToday === 0));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends even an irreversible direction to review when the grant allows it", () =>
    Effect.gen(function* () {
      const { calls, grant } = yield* begin;
      const call = yield* raised(calls, {
        reverse: {
          reversible: false,
          how: "A merge cannot be taken back.",
          cost: "A revert commit",
          undoEstimate: null,
        },
      });

      assert.strictEqual(call.status, "to-review");
      assert.strictEqual(call.chosen, "merge");
      assert.strictEqual(call.actedAt, START);
      assert.strictEqual(call.outsideGrant, false);
      assert.strictEqual(call.grantEntryId, "grant_seed-01-merge");
      assert.equal((yield* grant.entries).find((entry) => entry.action === "merge")?.usedToday, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a direction without a grant action or outside reason", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const error = yield* calls.raise(asThread, draft({ grantRequest: null })).pipe(Effect.flip);
      assert.equal(error.reason, "call_card_invalid");
      assert.equal(error.detail, "Name the grant action this needs, or give outsideGrantReason");
      assert.deepEqual(yield* calls.open, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("holds a direction with an outside-grant reason for the person", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const call = yield* raised(calls, outside);
      assert.strictEqual(call.status, "waits-for-you");
      assert.strictEqual(call.chosen, null);
      assert.strictEqual(call.outsideGrant, true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("merges concurrent normalized repeats and opens one decision per subject", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const rules = yield* Rules.WakeRules;
      yield* rules.start();
      const changes = yield* Queue.unbounded<CallChange>();
      yield* Stream.runForEach(calls.changes, (change) => Queue.offer(changes, change)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const first = yield* calls.raise(asThread, draft(outside));
      assert.isFalse(first.merged);
      assert.equal(first.repeats, 1);
      yield* TestClock.adjust("1 minute");
      const repeats = yield* Effect.forEach(
        ["MERGE   the external docs now!", "Merge, the external docs now."],
        (question) => calls.raise(asThread, draft({ ...outside, question })),
        { concurrency: 2 },
      );
      assert.deepEqual(repeats.map((r) => r.repeats).toSorted(), [2, 3]);
      assert.isTrue(repeats.every((r) => r.merged && r.call.id === first.call.id && !r.mayAct));
      const store = yield* CoordinatorStore.CoordinatorStore;
      const [row] = yield* store.listRecords({ kind: "call", limit: 1 });
      assert.equal(row?.updatedAt, "2026-12-13T10:31:00.000Z");
      assert.equal(row?.body.repeats, 3);
      const other = yield* calls.raise(
        asThread,
        draft({ ...outside, threadId: ThreadId.make("thread:another") }),
      );
      assert.notEqual(other.call.id, first.call.id);
      assert.isFalse(other.merged);
      const raisedChanges = yield* Queue.takeN(changes, 4);
      assert.deepEqual(
        raisedChanges.map(({ kind, callId }) => [kind, callId]),
        [
          ["decision-opened", first.call.id],
          ["call-changed", first.call.id],
          ["call-changed", first.call.id],
          ["decision-opened", other.call.id],
        ],
      );
      yield* TestClock.adjust("1 second");
      const fires = (yield* rules.states).find((rule) => rule.id === "decision-opened")!.firesToday;
      assert.deepEqual(fires.map((fire) => fire.threadId).toSorted(), [
        ThreadId.make("thread:another"),
        worker,
      ]);
    }).pipe(Effect.provide(withRules)),
  );

  it.effect("logs an implementation call even when its question matches an open direction", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const direction = yield* raised(calls, outside);
      const implementation = yield* calls.raise(
        asThread,
        draft({ ...outside, class: "implementation" }),
      );
      assert.isFalse(implementation.merged);
      assert.notEqual(implementation.call.id, direction.id);
      assert.equal(implementation.call.status, "logged");
      assert.equal((yield* calls.open).find((call) => call.id === direction.id)?.repeats, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("merges a to-review repeat without authorizing or charging another action", () =>
    Effect.gen(function* () {
      const { calls, grant } = yield* begin;
      const first = yield* raised(calls);
      const repeat = yield* calls.raise(asThread, draft());
      assert.isTrue(repeat.merged);
      assert.equal(repeat.call.id, first.id);
      assert.isFalse(repeat.mayAct);
      assert.equal((yield* grant.entries).find((entry) => entry.action === "merge")?.usedToday, 1);
      yield* calls.decide(person, first.id, { action: "keep" });
      assert.notEqual((yield* raised(calls)).id, first.id);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps denied and outside-grant repeats separate from a to-review call", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const first = yield* raised(calls);
      const denied = yield* calls.raise(asThread, draft({ grantRequest: OUTSIDE_GRANT }));
      assert.isFalse(denied.merged);
      assert.isFalse(denied.mayAct);
      assert.notEqual(denied.call.id, first.id);
      assert.equal(denied.call.status, "waits-for-you");
      const repeat = yield* calls.raise(
        asThread,
        draft({
          grantRequest: null,
          outsideGrantReason: outside.outsideGrantReason,
        }),
      );
      assert.isTrue(repeat.merged);
      assert.isFalse(repeat.mayAct);
      assert.equal(repeat.call.id, denied.call.id);
      assert.equal((yield* raised(calls)).id, first.id);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("logs an implementation call as done on its run, whatever the grant says", () =>
    Effect.gen(function* () {
      const { calls, grant } = yield* begin;
      const { call, mayAct } = yield* calls.raise(
        asThread,
        draft({ class: "implementation", grantRequest: OUTSIDE_GRANT }),
      );

      assert.strictEqual(call.status, "logged");
      assert.strictEqual(call.actedAt, START);
      assert.strictEqual(call.chosen, "merge");
      assert.isTrue(mayAct);
      assert.deepStrictEqual(yield* calls.open, []);
      assert.deepStrictEqual(
        (yield* calls.implementationToday).map((entry) => entry.id),
        [call.id],
      );
      assert.isTrue((yield* grant.entries).every((entry) => entry.usedToday === 0));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses a card that fails the lint, listing each field and problem, and stores nothing",
    () =>
      Effect.gen(function* () {
        const { calls } = yield* begin;
        const result = yield* calls
          .raise(
            asThread,
            draft({
              question: "Merge 1235-foobar-woowoo?",
              why: [{ text: "Checks are green.", source }],
              reverse: {
                reversible: true,
                how: "Run `git revert`.",
                cost: "One commit",
                undoEstimate: null,
              },
            }),
          )
          .pipe(Effect.result);

        assert.strictEqual(failureOf(result), "call_card_invalid");
        if (Result.isFailure(result)) {
          assert.deepStrictEqual(result.failure.detail.split("\n"), [
            "question: bare-id",
            "why: count",
            "reverse.how: command-for-person",
          ]);
        }
        assert.deepStrictEqual(yield* calls.list({ limit: 50 }), []);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses a bare identifier in a question, a hex run and a dispatch run id included",
    () =>
      Effect.gen(function* () {
        const { calls } = yield* begin;
        for (const question of [
          "Merge 1235-foobar-woowoo now?",
          "Merge commit 9f3c2ab1d now?",
          "Stop run r-12ab-34 now?",
        ]) {
          const result = yield* calls.raise(asThread, draft({ question })).pipe(Effect.result);
          assert.strictEqual(failureOf(result), "call_card_invalid");
          if (Result.isFailure(result))
            assert.strictEqual(result.failure.detail, "question: bare-id");
        }
      }).pipe(Effect.provide(testLayer)),
  );
});

describe("deciding a call", () => {
  it.effect("approves a waiting call with the option the person picked", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, { grantRequest: OUTSIDE_GRANT });
      yield* TestClock.adjust("1 minute");

      const approved = yield* calls.decide(person, waiting.id, {
        action: "approve",
        option: "wait",
      });
      assert.strictEqual(approved.status, "approved");
      assert.strictEqual(approved.chosen, "wait");
      assert.strictEqual(approved.previousStatus, "waits-for-you");
      assert.strictEqual(approved.reviewedAt, "2026-12-13T10:31:00.000Z");
      assert.deepStrictEqual(yield* calls.list({ status: "approved", limit: 10 }), [approved]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("declines a waiting call with not-now and keeps nothing chosen", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const declined = yield* calls.decide(person, waiting.id, { action: "not-now" });
      assert.strictEqual(declined.status, "declined");
      assert.strictEqual(declined.chosen, null);
      assert.strictEqual(declined.previousStatus, "waits-for-you");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps and reverses a call that was acted on, each from to-review", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const first = yield* raised(calls);
      const second = yield* raised(calls, { question: "Merge the guide?" });

      const kept = yield* calls.decide(person, first.id, { action: "keep" });
      const reversed = yield* calls.decide(person, second.id, { action: "reverse" });

      assert.deepStrictEqual(
        [kept.status, kept.previousStatus, kept.chosen],
        ["kept", "to-review", "merge"],
      );
      assert.deepStrictEqual([reversed.status, reversed.previousStatus], ["reversed", "to-review"]);
      assert.strictEqual(kept.actedAt, START);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses every transition the table does not allow", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const review = yield* raised(calls);
      const logged = yield* raised(calls, { class: "implementation", question: "Log the change?" });
      const refusedReasons = (id: CoordinatorCall["id"], decision: CallDecision) =>
        Effect.map(calls.decide(person, id, decision).pipe(Effect.result), failureOf);

      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "keep" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "reverse" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "undo" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "approve", option: "unknown" }),
        "call_transition_refused",
      );
      assert.strictEqual(yield* refusedReasons(review.id, approveMerge), "call_transition_refused");
      assert.strictEqual(
        yield* refusedReasons(review.id, { action: "not-now" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(review.id, { action: "undo" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(logged.id, { action: "keep" }),
        "call_transition_refused",
      );

      yield* calls.decide(person, waiting.id, approveMerge);
      assert.strictEqual(
        yield* refusedReasons(waiting.id, approveMerge),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "not-now" }),
        "call_transition_refused",
      );
      assert.strictEqual(
        yield* refusedReasons(waiting.id, { action: "keep" }),
        "call_transition_refused",
      );

      assert.strictEqual((yield* calls.list({ limit: 10, status: "to-review" })).length, 1);
      assert.strictEqual((yield* calls.list({ limit: 10, status: "waits-for-you" })).length, 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails not_found for a call that does not exist", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const result = yield* calls
        .decide(person, CoordinatorCallId.make("call_missing"), { action: "keep" })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(result), "not_found");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a thread caller deciding, asking why, and leaves the call untouched", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);

      const decided = yield* calls.decide(asThread, waiting.id, approveMerge).pipe(Effect.result);
      const asked = yield* calls.askWhy(asThread, waiting.id, "Why?").pipe(Effect.result);

      assert.strictEqual(failureOf(decided), "grant_refused");
      assert.strictEqual(failureOf(asked), "grant_refused");
      assert.deepStrictEqual(yield* calls.list({ limit: 10 }), [waiting]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("undoes a decision on the same local day and restores the call as it was", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const review = yield* raised(calls);
      yield* calls.decide(person, waiting.id, approveMerge);
      yield* calls.decide(person, review.id, { action: "reverse" });
      // The clock starts at 10:30 UTC, already 23:30 in UTC+13, so a longer step crosses local midnight there.
      yield* TestClock.adjust("1 minute");

      const restoredWaiting = yield* calls.decide(person, waiting.id, { action: "undo" });
      const restoredReview = yield* calls.decide(person, review.id, { action: "undo" });

      assert.deepStrictEqual(restoredWaiting, waiting);
      assert.deepStrictEqual(restoredReview, review);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("clears actedAt when undoing an approval that was already carried out", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      yield* calls.decide(person, waiting.id, approveMerge);
      const applied = yield* calls.complete(waiting.id, { done: "applied", note: "merged" });
      assert.strictEqual(applied.actedAt, START);

      const restored = yield* calls.decide(person, waiting.id, { action: "undo" });

      assert.strictEqual(restored.status, "waits-for-you");
      assert.strictEqual(restored.actedAt, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses to undo a decision made on an earlier day", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      yield* calls.decide(person, waiting.id, { action: "not-now" });
      yield* TestClock.adjust("48 hours");

      const result = yield* calls
        .decide(person, waiting.id, { action: "undo" })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(result), "call_transition_refused");
      assert.strictEqual((yield* calls.list({ limit: 10 }))[0]!.status, "declined");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("emits person-acted-on-call for approve, reverse and ask-why only", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const acted = yield* watchActed(calls);
      const waiting = yield* raised(calls, outside);
      const toDecline = yield* raised(calls, { ...outside, question: "Merge the external guide?" });
      const toKeep = yield* raised(calls);
      const toReverse = yield* raised(calls, { question: "Merge the guide?" });

      yield* calls.decide(person, toDecline.id, { action: "not-now" });
      yield* calls.decide(person, toKeep.id, { action: "keep" });
      yield* calls.decide(person, toKeep.id, { action: "undo" });
      yield* calls.decide(person, waiting.id, approveMerge);
      yield* calls.decide(person, toReverse.id, { action: "reverse" });
      yield* calls.askWhy(person, toKeep.id, "Why keep it?");

      assert.deepStrictEqual(yield* Queue.takeN(acted, 3), [
        { kind: "person-acted-on-call", callId: waiting.id, threadId: worker, action: "approve" },
        { kind: "person-acted-on-call", callId: toReverse.id, threadId: worker, action: "reverse" },
        { kind: "person-acted-on-call", callId: toKeep.id, threadId: worker, action: "ask-why" },
      ]);
      assert.strictEqual(yield* Queue.size(acted), 0);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("asking why and completing a call", () => {
  it.effect("persists a chat answer, emits only call-changed, and clears the answer on undo", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const changes = yield* Queue.unbounded<CallChange>();
      yield* Stream.runForEach(calls.changes, (change) => Queue.offer(changes, change)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const invalid = yield* calls
        .complete(waiting.id, { done: "answered-in-chat", optionId: "unknown" })
        .pipe(Effect.flip);
      assert.equal(invalid.reason, "call_transition_refused");
      const approved = yield* calls.complete(waiting.id, {
        done: "answered-in-chat",
        optionId: "wait",
        note: "Wait until Monday.",
      });
      assert.equal(approved.status, "approved");
      assert.equal(approved.answeredIn, "chat");
      assert.equal(approved.chosen, "wait");
      assert.equal(approved.note, "Wait until Monday.");
      assert.deepEqual(yield* calls.list({ limit: 1 }), [approved]);
      assert.deepEqual(yield* calls.open, []);
      assert.deepEqual(yield* calls.decide(person, waiting.id, { action: "undo" }), waiting);
      assert.deepEqual(
        (yield* Queue.takeN(changes, 2)).map((c) => c.kind),
        ["call-changed", "call-changed"],
      );
      const plain = yield* calls.complete(waiting.id, { done: "answered-in-chat" });
      assert.equal(plain.chosen, null);
      assert.equal(plain.answeredIn, "chat");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("withdraws a waiting card for good, keeping the reason on today's list", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const review = yield* raised(calls, { question: "Merge the guide?" });
      const withdraw = { done: "withdrawn", note: "The docs were merged by hand." } as const;

      const withdrawn = yield* calls.complete(waiting.id, withdraw);
      assert.deepStrictEqual(
        [withdrawn.status, withdrawn.chosen, withdrawn.note],
        ["superseded", null, "The docs were merged by hand."],
      );
      assert.deepStrictEqual(yield* calls.reviewedToday, [
        {
          id: waiting.id,
          question: waiting.question,
          status: "superseded",
          at: START,
          threadId: worker,
          note: "The docs were merged by hand.",
        },
      ]);
      const refusals = yield* Effect.all([
        calls.complete(review.id, withdraw).pipe(Effect.flip),
        calls.decide(person, waiting.id, { action: "undo" }).pipe(Effect.flip),
      ]);
      assert.deepStrictEqual(
        refusals.map((error) => error.reason),
        ["call_transition_refused", "call_transition_refused"],
      );
      assert.deepEqual(yield* calls.open, [review]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("withdraws a to-review card only in favour of an open one on the same thread", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const old = yield* raised(calls);
      const closed = yield* raised(calls, outside);
      const elsewhere = yield* raised(calls, {
        question: "Merge the changelog?",
        threadId: ThreadId.make("thread:other"),
      });
      const replacement = yield* raised(calls, { question: "Merge the guide?" });
      const withdraw = { done: "withdrawn", note: "Replaced by the guide merge." } as const;
      yield* calls.complete(closed.id, withdraw);

      const refusals = yield* Effect.forEach(
        [undefined, closed.id, old.id, elsewhere.id, CoordinatorCallId.make("call_none")],
        (replacedBy) =>
          calls
            .complete(old.id, { ...withdraw, ...(replacedBy && { replacedBy }) })
            .pipe(Effect.flip),
      );
      assert.deepStrictEqual(
        refusals.map((error) => error.reason),
        Array.from({ length: 5 }, () => "call_transition_refused"),
      );

      const withdrawn = yield* calls.complete(old.id, {
        ...withdraw,
        replacedBy: replacement.id,
      });
      assert.deepStrictEqual(
        [withdrawn.status, withdrawn.previousStatus, withdrawn.note],
        ["superseded", "to-review", "Replaced by the guide merge."],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a chat answer on a to-review call", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const review = yield* raised(calls);
      const error = yield* calls
        .complete(review.id, { done: "answered-in-chat" })
        .pipe(Effect.flip);
      assert.equal(error.reason, "call_transition_refused");
      assert.include(error.detail, "to-review");
      assert.deepEqual(yield* calls.open, [review]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records a question, then answers the oldest unanswered one", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const call = yield* raised(calls);
      yield* calls.askWhy(person, call.id, "Why now?");
      yield* TestClock.adjust("1 minute");
      yield* calls.askWhy(person, call.id, "And why this repository?");
      yield* TestClock.adjust("1 minute");

      const answered = yield* calls.complete(call.id, { answerWhy: "The checks are green." });
      assert.deepStrictEqual(answered.askWhy, [
        {
          at: START,
          question: "Why now?",
          answer: "The checks are green.",
          answeredAt: "2026-12-13T10:32:00.000Z",
        },
        {
          at: "2026-12-13T10:31:00.000Z",
          question: "And why this repository?",
          answer: null,
          answeredAt: null,
        },
      ]);

      const second = yield* calls.complete(call.id, { answerWhy: "It is in the grant." });
      assert.strictEqual(second.askWhy[1]!.answer, "It is in the grant.");
      const none = yield* calls.complete(call.id, { answerWhy: "Again" }).pipe(Effect.result);
      assert.strictEqual(failureOf(none), "call_transition_refused");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("marks an approved call applied and refuses applying one nobody approved", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const waiting = yield* raised(calls, outside);
      const early = yield* calls
        .complete(waiting.id, { done: "applied", note: "merged" })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(early), "call_transition_refused");

      yield* calls.decide(person, waiting.id, approveMerge);
      yield* TestClock.adjust("5 minutes");
      const applied = yield* calls.complete(waiting.id, { done: "applied", note: "merged" });
      assert.strictEqual(applied.status, "approved");
      assert.strictEqual(applied.actedAt, "2026-12-13T10:35:00.000Z");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "accepts done reversed only for a reversed call and keeps when it was first acted on",
    () =>
      Effect.gen(function* () {
        const { calls } = yield* begin;
        const call = yield* raised(calls);
        const early = yield* calls
          .complete(call.id, { done: "reversed", note: "undone" })
          .pipe(Effect.result);
        assert.strictEqual(failureOf(early), "call_transition_refused");

        yield* calls.decide(person, call.id, { action: "reverse" });
        yield* TestClock.adjust("5 minutes");
        const done = yield* calls.complete(call.id, { done: "reversed", note: "undone" });
        assert.strictEqual(done.status, "reversed");
        assert.strictEqual(done.actedAt, START);
      }).pipe(Effect.provide(testLayer)),
  );
});

describe("listing calls", () => {
  it.effect(
    "lists calls waiting for the person before calls to review, newest first, at most 50",
    () =>
      Effect.gen(function* () {
        const { calls } = yield* begin;
        const review = yield* raised(calls);
        yield* TestClock.adjust("1 second");
        const olderWaiting = yield* raised(calls, outside);
        yield* TestClock.adjust("1 second");
        const newerWaiting = yield* raised(calls, {
          ...outside,
          question: "Merge the external guide?",
        });
        yield* TestClock.adjust("1 second");
        const newerReview = yield* raised(calls, { question: "Merge the guide?" });

        assert.deepStrictEqual(
          (yield* calls.open).map((call) => call.id),
          [newerWaiting.id, olderWaiting.id, newerReview.id, review.id],
        );

        for (let index = 0; index < 55; index++) {
          yield* TestClock.adjust("1 second");
          yield* raised(calls, { ...outside, question: `Merge chapter ${index}?` });
        }
        const open = yield* calls.open;
        assert.strictEqual(open.length, 50);
        assert.isTrue(open.every((call) => call.status === "waits-for-you"));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("filters by status and creation time and caps the page at 100", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const first = yield* raised(calls, outside);
      yield* TestClock.adjust("1 minute");
      const second = yield* raised(calls, { ...outside, question: "Merge the external guide?" });
      yield* TestClock.adjust("1 minute");
      const third = yield* raised(calls);

      assert.deepStrictEqual(
        (yield* calls.list({ limit: 10 })).map((call) => call.id),
        [third.id, second.id, first.id],
      );
      assert.deepStrictEqual(
        (yield* calls.list({ limit: 10, status: "waits-for-you" })).map((call) => call.id),
        [second.id, first.id],
      );
      assert.deepStrictEqual(
        (yield* calls.list({ limit: 10, before: third.createdAt })).map((call) => call.id),
        [second.id, first.id],
      );
      assert.deepStrictEqual(
        (yield* calls.list({ limit: 1 })).map((call) => call.id),
        [third.id],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("summarizes today's reviewed calls by decision time and drops them the next day", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const first = yield* raised(calls, outside);
      const second = yield* raised(calls, { question: "Merge the guide?" });
      const untouched = yield* raised(calls, { ...outside, question: "Merge the external guide?" });
      yield* TestClock.adjust("1 minute");
      yield* calls.decide(person, first.id, approveMerge);
      yield* TestClock.adjust("1 minute");
      yield* calls.decide(person, second.id, { action: "keep" });

      assert.deepStrictEqual(yield* calls.reviewedToday, [
        {
          id: second.id,
          question: second.question,
          status: "kept",
          at: "2026-12-13T10:32:00.000Z",
          threadId: worker,
        },
        {
          id: first.id,
          question: first.question,
          status: "approved",
          at: "2026-12-13T10:31:00.000Z",
          threadId: worker,
        },
      ]);
      assert.isFalse((yield* calls.reviewedToday).some((summary) => summary.id === untouched.id));

      yield* TestClock.adjust("48 hours");
      assert.deepStrictEqual(yield* calls.reviewedToday, []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("a dispatch decision answered elsewhere", () => {
  it.effect("supersedes only the waiting call linked to that decision", () =>
    Effect.gen(function* () {
      const { calls } = yield* begin;
      const linked = yield* raised(calls, {
        ...outside,
        question: "Merge the introduction?",
        dispatchDecision: { dir: "/work/a", id: "d1" },
      });
      const otherDecision = yield* raised(calls, {
        ...outside,
        question: linked.question,
        dispatchDecision: { dir: "/work/a", id: "d2" },
      });
      const otherDir = yield* raised(calls, {
        ...outside,
        question: linked.question,
        dispatchDecision: { dir: "/work/b", id: "d1" },
      });
      const unlinked = yield* raised(calls, { ...outside, question: linked.question });
      const repeat = yield* calls.raise(
        asThread,
        draft({ ...outside, question: linked.question, dispatchDecision: linked.dispatchDecision }),
      );
      assert.isTrue(repeat.merged);
      assert.equal(repeat.call.id, linked.id);
      const acted = yield* raised(calls, { dispatchDecision: { dir: "/work/a", id: "d1" } });

      const superseded = yield* calls.supersedeForDecision("/work/a", "d1", "merge");

      assert.deepStrictEqual(
        superseded.map((call) => [call.id, call.status, call.previousStatus]),
        [[linked.id, "superseded", "waits-for-you"]],
      );
      assert.deepStrictEqual(
        (yield* calls.reviewedToday).map(({ id, note }) => [id, note]),
        [[linked.id, "Settled in dispatch: merge"]],
      );
      const statuses = Object.fromEntries(
        (yield* calls.list({ limit: 10 })).map((call) => [call.id, call.status]),
      );
      assert.deepStrictEqual(statuses, {
        [linked.id]: "superseded",
        [otherDecision.id]: "waits-for-you",
        [otherDir.id]: "waits-for-you",
        [unlinked.id]: "waits-for-you",
        [acted.id]: "to-review",
      });
      assert.deepStrictEqual(yield* calls.supersedeForDecision("/work/a", "d1", null), []);
    }).pipe(Effect.provide(testLayer)),
  );
});
