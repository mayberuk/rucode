import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChiefError,
  EnvironmentId,
  EventId,
  RunId,
  type OrchestrationV2Command,
  OrchestratorMcpFailure,
  ThreadId,
  type ChiefWorkRef,
  type ChiefCardAnswer,
  type CoordinatorCall,
  type ChiefReceiveAnswerParameters,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { recordAsks, detectAsks } from "../orchestration-v2/needsYouQuestions.ts";
import type { DpQuestion } from "./dpQuestions.ts";
import * as ChiefCards from "../chief/ChiefCards.ts";
import * as ChiefRecords from "../chief/ChiefRecords.ts";

import * as Chief from "../chief/ChiefService.ts";
import * as Services from "../chief/services.ts";
import * as ServerConfig from "../config.ts";
import * as Calls from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
import * as Grant from "../coordinator/CoordinatorGrant.ts";
import {
  decodeAnswer,
  noLinkedEnvironments,
  OWN_ENVIRONMENT,
  stubEnvironment,
} from "../coordinator/CoordinatorGrant.testkit.ts";
import * as Registry from "../coordinator/CoordinatorRegistry.ts";
import { usageTestLayer } from "../coordinator/CoordinatorUsage.testkit.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChiefQuestions from "./chiefQuestions.ts";

const peer = EnvironmentId.make("desk");
const coordinator = ThreadId.make("planner");
const base = Calls.layer.pipe(
  Layer.provideMerge(Grant.layer),
  Layer.provideMerge(Registry.layer),
  Layer.provideMerge(
    Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer, ProcessRunner.layer),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest("/work/main", { prefix: "chief-routing-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(noLinkedEnvironments),
);
const choice: ChiefCardAnswer = {
  kind: "option",
  optionKey: "wait",
  text: null,
  at: "1970-01-01T00:00:00.000Z",
  by: "chief",
};
const fixture = Effect.gen(function* () {
  const state = {
    place: "linked" as "here" | "linked" | "off",
    reachable: true,
    acceptingReplies: true,
    directoryDown: false,
    refused: false,
    canNotify: true,
    openQuestions: [] as ChiefWorkRef[],
    failed: false,
  };
  const messages: string[] = [];
  const replies: string[] = [];
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const links = yield* PeerLinks;
  const dismissed: string[] = [];
  const router = yield* ChiefQuestions.make.pipe(
    Effect.provideService(ThreadManagementService, {
      dispatch: (command: OrchestrationV2Command) =>
        Effect.sync(() => {
          if (command.type === "thread.question.dismiss") dismissed.push(command.questionKey);
          return {};
        }),
    } as unknown as ThreadManagementService["Service"]),
    Effect.provideService(PeerLinks, {
      ...links,
      list: Effect.sync(() => [
        {
          environmentId: peer,
          label: "desk",
          urls: [],
          access: "full-access" as const,
          linkedAt: DateTime.makeUnsafe(0),
          expiresAt: DateTime.makeUnsafe(86400000),
          lastReachedAt: null,
          lastError: null,
          status: state.reachable ? ("reachable" as const) : ("unreachable" as const),
        },
      ]),
    }),
    Effect.provideService(ServerEnvironment.ServerEnvironment, stubEnvironment),
    Effect.provideService(CoordinatorDirectory, {
      peers: Effect.succeed([]),
      chiefs: Effect.succeed([]),
      resolveFor: () => Effect.succeed({ kind: "none", unreachable: [] }),
      chiefRoutes: Effect.sync(() =>
        state.directoryDown
          ? [{ environmentId: peer, unreachable: true, wasChief: true, chief: null }]
          : state.place === "linked"
            ? [
                {
                  environmentId: peer,
                  unreachable: false,
                  wasChief: true,
                  chief: {
                    environmentId: peer,
                    createdAt: choice.at,
                    failed: state.failed,
                    openQuestions: state.openQuestions,
                  },
                },
              ]
            : [],
      ),
    }),
    Effect.provideService(Services.ChiefDirectory, {
      here: Effect.sync(() =>
        state.place === "here"
          ? {
              thread: {
                ...liveThreadShell(ThreadId.make("chief")),
                status: state.failed ? ("failed" as const) : ("idle" as const),
              },
              profile: null,
            }
          : null,
      ),
      find: Effect.sync(() =>
        state.place === "off"
          ? null
          : state.place === "here"
            ? { place: "here" as const }
            : { place: "linked" as const, environmentId: peer },
      ),
    }),
    Effect.provideService(Services.ChiefService, {
      ...Chief.unavailable,
      tell: (text) =>
        state.reachable && state.canNotify
          ? Effect.sync(() => {
              messages.push(text);
            })
          : Services.notAvailable(),
    }),
    Effect.provideService(WakeScheduler.WakeDelivery, {
      deliver: ({ text }) =>
        state.acceptingReplies
          ? Effect.sync(() => {
              replies.push(text);
            })
          : Effect.fail(new WakeScheduler.WakeDeliveryError({ detail: "offline" })),
    }),
    Effect.provideService(PeerMcpClient.PeerMcpClient, {
      diagnose: () => Effect.die("unused"),
      call: (request) =>
        Effect.suspend(() => {
          sent.push({ name: request.tool, input: request.arguments });
          if (state.refused)
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: JSON.stringify(
                  new ChiefError({ reason: "closed", detail: "The person already decided." }),
                ),
              }),
            );
          return state.reachable
            ? decodeAnswer(request.success, {})
            : Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: "offline" }),
              );
        }),
    }),
  );
  if (!router) return yield* Effect.die("Missing router");
  const store = yield* CoordinatorStore.CoordinatorStore;
  yield* store.putSetting("coordinatorThreadId", coordinator, choice.at);
  const calls = yield* Calls.CoordinatorCalls;
  const source = { kind: "repo" as const, ref: "notes", label: "notes" };
  const raise = Effect.fnUntraced(function* (
    question = "Ship today?",
    changes: Partial<Pick<CoordinatorCall, "dispatchDecision" | "reverse">> = {},
  ) {
    const { call } = yield* calls.raise(
      { kind: "thread", threadId: coordinator },
      {
        threadId: null,
        class: "direction",
        outsideGrantReason: "Timing needs a decision.",
        question,
        options: [
          { key: "ship", label: "Ship now" },
          { key: "wait", label: "Wait for review" },
        ],
        recommended: "wait",
        why: [
          { text: "Reviews are open.", source },
          { text: "There is time.", source },
        ],
        rejected: [{ option: "ship", text: "No reviews yet." }],
        reverse: { reversible: true, how: "Revert", cost: "One commit", undoEstimate: null },
        evidence: [],
        evidenceNote: "none",
        comparison: null,
        dispatchDecision: null,
        ...changes,
      },
    );
    const ref: ChiefWorkRef = {
      kind: "coordinator-call",
      environmentId: OWN_ENVIRONMENT,
      id: call.id,
    };
    return { call, ref };
  });
  const sync = Effect.flatMap(calls.open, (waiting) => router.sync([], waiting));
  return { router, raise, sync, calls, state, messages, replies, sent, store, dismissed };
});

it.effect(
  "sends the reasons and options to Chief here, and returns every unanswered call when switched off",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.state.place = "here";
      const { ref, call } = yield* f.raise();
      yield* f.raise("Wait until Monday?");
      yield* f.sync;
      expect(call.waitsForChief).toBe(true);
      expect(f.messages).toHaveLength(2);
      expect(JSON.parse(f.messages[0]!)).toMatchObject({
        ref,
        text: "Ship today?",
        why: "Reviews are open.\nThere is time.",
        options: [{ key: "ship" }, { key: "wait" }],
      });
      f.state.place = "off";
      yield* f.sync;
      expect((yield* f.calls.open).map((c) => c.waitsForChief)).toEqual([false, false]);
      expect(yield* Effect.isFailure(f.router.answerCoordinator({ ref, answer: choice }))).toBe(
        true,
      );
    }).pipe(Effect.provide(base)),
);

it.effect(
  "retries a linked question, accepts only the intended Chief and returns the first answer on replay",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.state.reachable = false;
      const { call, ref } = yield* f.raise();
      expect(call.waitsForChief).not.toBe(true);
      expect(f.router.pendingCalls.has(call.id)).toBe(true);
      f.state.place = "off";
      yield* TestClock.adjust("1 minute");
      yield* f.sync;
      expect(f.router.pendingCalls.has(call.id)).toBe(true);
      f.state.place = "linked";
      f.state.reachable = true;
      yield* f.sync;
      expect((yield* f.calls.open)[0]?.waitsForChief).toBe(true);
      expect(f.sent.map((entry) => entry.name)).toEqual([
        "chief_receive_question",
        "chief_receive_question",
      ]);
      expect(f.sent[1]?.input.ref).toEqual(ref);
      const reply: typeof ChiefReceiveAnswerParameters.Type = { ref, answer: choice };
      expect(yield* Effect.isFailure(f.router.resolve(reply, EnvironmentId.make("other")))).toBe(
        true,
      );
      expect(yield* f.router.resolve(reply, peer)).toEqual(choice);
      expect(
        yield* f.router.resolve({ ref, answer: { ...choice, optionKey: "ship" } }, peer),
      ).toEqual(choice);
      expect(f.replies).toHaveLength(1);
      expect(yield* f.calls.open).toEqual([]);
      expect((yield* f.calls.list({ limit: 1 }))[0]).toMatchObject({
        status: "approved",
        chosen: "wait",
        waitsForChief: false,
      });
    }).pipe(Effect.provide(base)),
);

it.effect("leaves the person able to decide when a local Chief cannot receive a question", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    f.state.reachable = false;
    const { call } = yield* f.raise();
    expect(call.waitsForChief).not.toBe(true);
    expect(f.router.pendingCalls.has(call.id)).toBe(false);
    f.state.reachable = true;
    yield* f.sync;
    expect(f.messages).toEqual([]);
    yield* f.calls.decide({ kind: "person" }, call.id, { action: "approve", option: "wait" });
  }).pipe(Effect.provide(base)),
);

it.effect("retains the first answer when notifying the coordinator initially fails", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    const { ref } = yield* f.raise();
    f.state.acceptingReplies = false;
    expect(yield* Effect.isFailure(f.router.answerCoordinator({ ref, answer: choice }))).toBe(true);
    f.state.acceptingReplies = true;
    const retried = yield* f.router.answerCoordinator({
      ref,
      answer: { ...choice, optionKey: "ship" },
    });
    expect(retried.optionKey).toBe("wait");
    expect(f.replies).toHaveLength(1);
    expect(f.replies[0]).toContain('"optionKey":"wait"');
  }).pipe(Effect.provide(base)),
);

it.effect("stops retrying after fifteen minutes even when the peer returns", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.reachable = false;
    const { call } = yield* f.raise();
    yield* TestClock.adjust("14 minutes");
    yield* f.sync;
    expect(f.router.pendingCalls.has(call.id)).toBe(true);
    yield* TestClock.adjust("1 minute");
    yield* f.sync;
    expect(f.router.pendingCalls.has(call.id)).toBe(false);
    f.state.reachable = true;
    yield* f.sync;
    expect((yield* f.calls.open)[0]?.waitsForChief).not.toBe(true);
    expect(f.sent).toHaveLength(2);
    yield* f.calls.decide({ kind: "person" }, call.id, { action: "approve", option: "ship" });
  }).pipe(Effect.provide(base)),
);

const makeCards = Services.ChiefCards.pipe(
  Effect.provide(
    ChiefCards.layer.pipe(
      Layer.provide(ChiefRecords.layer),
      Layer.provide(
        Layer.succeed(Services.ChiefService, { ...Chief.unavailable, tell: () => Effect.void }),
      ),
      Layer.provide(
        Layer.succeed(Services.WorkState, {
          changes: Stream.never,
          read: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ),
);
const cardFor = (ref: ChiefWorkRef) => ({
  workspaceId: null,
  from: "Build",
  short: "Release",
  text: "Ship now?",
  why: "The release is ready.",
  options: [
    { key: "ship", label: "Ship now", means: ["Ship now"] },
    {
      key: "wait",
      label: "Wait for review",
      means: ["Wait for review"],
      tells: { who: "Planner", text: "Wait for Monday." },
    },
  ],
  otherwise: null,
  askAgainAt: "2027-01-01T00:00:00.000Z",
  irreversible: false,
  refs: [ref],
  always: null,
});
const dispatch: DpQuestion = {
  id: "111111111111-1",
  question: "Where should the files go?",
  for: "person",
  initiative: null,
  part: null,
  decision: null,
  options: [
    { key: "here", label: "Here" },
    { key: "there", label: "There" },
  ],
  why: "A choice is needed.",
  open: null,
  later: false,
  waitsFor: null,
  fallback: null,
  protected: null,
  guarded: false,
  estimateUsd: null,
  places: [],
  askedBy: null,
  earlier: null,
  changed: null,
  wouldPick: null,
  raisedAt: choice.at,
  passedAt: null,
  endsAt: null,
  parkedAt: null,
  pending: null,
};

it.effect("refuses invented keys and swapped meanings before a person can answer a card", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    const { ref } = yield* f.raise();
    const cards = yield* makeCards;
    const draft = cardFor(ref);
    for (const changed of [{ key: "later" }, { label: "Ship now", means: ["Ship now"] }]) {
      const options = [draft.options[0]!, { ...draft.options[1]!, ...changed }];
      expect(yield* Effect.flip(cards.ask({ ...draft, options }))).toMatchObject({
        reason: "invalid-card",
      });
    }
    expect(yield* cards.open).toEqual([]);
  }).pipe(Effect.provide(base)),
);

it.effect(
  "keeps Dispatch decisions and irreversible calls with the person even for stale routes",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.state.place = "here";
      for (const protectedCall of [
        { dispatchDecision: { dir: "/work/a", id: "d1" } },
        {
          reverse: {
            reversible: false,
            how: "Cannot be undone",
            cost: "Permanent",
            undoEstimate: null,
          },
        },
      ]) {
        const { call, ref } = yield* f.raise("Ship today?", protectedCall);
        expect(call.waitsForChief).not.toBe(true);
        yield* f.calls.setWaitingForChief(call.id, true);
        for (const by of ["chief", "time"] as const)
          expect(yield* Effect.isFailure(f.calls.answerFromChief(call.id, { ...choice, by }))).toBe(
            true,
          );
        yield* f.sync;
        expect(yield* Effect.isFailure(f.router.answerCoordinator({ ref, answer: choice }))).toBe(
          true,
        );
      }
      expect(f.messages).toEqual([]);
      expect((yield* f.calls.open).every((c) => !c.waitsForChief)).toBe(true);
    }).pipe(Effect.provide(base)),
);

it.effect(
  "keeps delivered calls during a missed directory read and queues new calls for the same Chief",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const first = yield* f.raise();
      yield* TestClock.adjust("20 minutes");
      f.state.place = "off";
      f.state.directoryDown = true;
      yield* f.sync;
      expect((yield* f.calls.open)[0]?.waitsForChief).toBe(true);
      const next = yield* f.raise("Release on Monday?");
      expect(f.router.pendingCalls.has(next.call.id)).toBe(true);
      yield* TestClock.adjust("14 minutes");
      yield* f.sync;
      expect(f.router.pendingCalls.has(next.call.id)).toBe(true);
      f.state.place = "linked";
      f.state.directoryDown = false;
      yield* f.sync;
      expect(f.sent.map((s) => s.input.ref)).toEqual([first.ref, next.ref]);
      yield* f.router.resolve({ ref: first.ref, answer: choice }, peer);
      f.state.place = "off";
      f.state.reachable = false;
      yield* f.sync;
      expect((yield* f.calls.open)[0]?.waitsForChief).toBe(true);
      yield* TestClock.adjust("15 minutes");
      yield* f.sync;
      expect((yield* f.calls.open)[0]?.waitsForChief).toBe(false);
    }).pipe(Effect.provide(base)),
);

it.effect("points protected Dispatch card choices to the person's original question", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    const cards = yield* makeCards;
    const ref = {
      kind: "dispatch-question",
      environmentId: OWN_ENVIRONMENT,
      id: dispatch.id,
    } as const;
    const draft = cardFor(ref);
    const result = yield* f.router.sync(
      [{ ...dispatch, guarded: true, options: draft.options }],
      [],
    );
    expect(result.hidden.size).toBe(0);
    expect((yield* Effect.flip(cards.ask(draft))).detail).toContain("original");
  }).pipe(Effect.provide(base)),
);

it.effect(
  "returns unanswered questions after thirty minutes or a failed turn, except one Chief still shows",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      f.state.place = "here";
      const other = { ...dispatch, id: "111111111111-2" };
      const questions = [dispatch, other];
      const cards = yield* makeCards;
      const draft = cardFor({
        kind: "dispatch-question",
        environmentId: OWN_ENVIRONMENT,
        id: other.id,
      });
      yield* f.router.sync(questions, []);
      const card = yield* cards.ask({
        ...draft,
        options: draft.options.map(({ key, label, means }) => ({ key, label, means })),
      });
      yield* cards.later({ cardId: card.id, until: "2027-01-01T00:00:00.000Z" });
      yield* TestClock.adjust("29 minutes");
      expect((yield* f.router.sync(questions, [])).hidden.size).toBe(2);
      yield* TestClock.adjust("1 minute");
      expect([...(yield* f.router.sync(questions, [])).hidden]).toEqual([other.id]);
      f.state.failed = true;
      expect([...(yield* f.router.sync(questions, [])).hidden]).toEqual([other.id]);
      f.state.failed = false;
      expect([...(yield* f.router.sync(questions, [])).hidden]).toEqual([other.id]);
      expect(f.messages).toHaveLength(2);
    }).pipe(Effect.provide(base)),
);

it.effect("returns a coordinator's call that Chief has not shown after thirty minutes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    yield* f.raise();
    yield* f.sync;
    yield* TestClock.adjust("30 minutes");
    yield* f.sync;
    expect((yield* f.calls.open)[0]?.waitsForChief).toBe(false);
  }).pipe(Effect.provide(base)),
);

it.effect("explains that Dispatch needs an option when Chief writes an answer", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.router.sync([dispatch], []);
    const ref = f.sent[0]!.input.ref as ChiefWorkRef;
    const refused = yield* Effect.flip(
      f.router.resolve(
        { ref, answer: { ...choice, kind: "typed", optionKey: null, text: "Here" } },
        peer,
      ),
    );
    expect(refused).toMatchObject({
      reason: "invalid-answer",
      detail: expect.stringContaining("option"),
    });
  }).pipe(Effect.provide(base)),
);

it.effect(
  "delivers a saved direct answer after a failed send without asking Chief to repeat it",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { ref } = yield* f.raise();
      f.state.acceptingReplies = false;
      expect(yield* Effect.isFailure(f.router.resolve({ ref, answer: choice }, peer))).toBe(true);
      f.state.acceptingReplies = true;
      yield* f.router.deliverReplies;
      yield* f.router.deliverReplies;
      expect(f.replies).toHaveLength(1);
      expect(f.replies[0]).toContain('"optionKey":"wait"');
      expect(f.sent).toHaveLength(1);
    }).pipe(Effect.provide(base)),
);

it.effect("returns the person's earlier choice and reports a refused card exactly once", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    const { ref, call } = yield* f.raise();
    yield* f.calls.decide({ kind: "person" }, call.id, { action: "approve", option: "ship" });
    expect(yield* f.router.answerCoordinator({ ref, answer: choice })).toMatchObject({
      by: "person",
      optionKey: "ship",
    });
    const other = yield* f.raise("Release on Monday?");
    yield* f.store.putRecord({
      kind: "question-reply",
      id: "out",
      createdAt: choice.at,
      updatedAt: choice.at,
      status: "pending",
      threadId: null,
      body: { ref: other.ref, answer: { ...choice, optionKey: "invalid" } },
    });
    yield* f.router.deliverReplies;
    yield* f.router.deliverReplies;
    expect(yield* f.store.listRecords({ kind: "question-reply", limit: -1 })).toEqual([]);
    expect(f.messages).toHaveLength(3);
    expect(f.messages.at(-1)).toContain("not delivered");
    expect(f.messages.at(-1)).toContain("option");
    expect(f.replies).toEqual([]);
  }).pipe(Effect.provide(base)),
);

it.effect("routes a native card answer through tells to the original call only once", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.state.place = "here";
    const { ref } = yield* f.raise();
    const cards = yield* makeCards;
    const card = yield* cards.ask(cardFor(ref));
    const listed = ChiefQuestions.item(card, null);
    yield* ChiefQuestions.answerCard(cards, listed.id, "wait");
    yield* ChiefQuestions.answerCard(cards, listed.id, "ship");
    yield* f.router.deliverReplies;
    yield* f.router.deliverReplies;
    expect((yield* f.calls.list({ limit: 1 }))[0]).toMatchObject({
      chosen: "wait",
      note: "Wait for Monday.",
    });
    expect(f.replies).toHaveLength(1);
    expect(f.replies[0]).toContain("Wait for Monday.");
  }).pipe(Effect.provide(base)),
);

it.effect(
  "sends Dispatch and a chat on the linked machine, skipping the chat copy and keeping personal decisions answerable",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const thread = liveThreadShell(ThreadId.make("driver"), { activeRunId: null });
      const { openQuestions } = recordAsks(
        { openQuestions: [], dismissedQuestionKeys: [], possibleQuestionAt: null },
        detectAsks(
          "**Needs your call — 1. Where should the files go?**\n**Needs your call — 2. Which colour?**\n**Needs your call — 3. Approve?**",
        ),
        { runId: RunId.make("one"), completedAt: thread.createdAt, answered: false },
      );
      expect(openQuestions).toHaveLength(3);
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
        id: EventId.make("created"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: thread.createdAt,
        payload: { ...thread, lastVisitedAt: null, openQuestions },
      });
      const question = { ...dispatch, question: openQuestions[0]!.text, places: [thread.id] };
      const questions = [
        question,
        { ...question, id: "111111111111-2", question: openQuestions[2]!.text, guarded: true },
      ];
      const routed = yield* f.router.sync(questions, []);
      expect([...routed.hidden]).toEqual([question.id]);
      expect(routed.withChief.map((q) => q.key)).toEqual(
        openQuestions.slice(0, 2).map((q) => q.key),
      );
      yield* f.router.sync(questions, []);
      expect(f.sent).toHaveLength(3);
      expect(f.sent[2]?.input).toMatchObject({
        ref: { kind: "thread", id: thread.id },
        text: openQuestions[1]!.text,
      });
      const chatRef = f.sent[2]!.input.ref as ChiefWorkRef;
      f.state.openQuestions = [chatRef];
      yield* TestClock.adjust("30 minutes");
      const expired = yield* f.router.sync(questions, []);
      expect(expired.hidden.size).toBe(0);
      expect(expired.withChief).toEqual([{ threadId: thread.id, key: openQuestions[1]!.key }]);
      yield* f.router.resolve(
        { ref: chatRef, answer: { ...choice, kind: "typed", optionKey: null, text: "Blue" } },
        peer,
      );
      expect(f.dismissed).toEqual([openQuestions[1]!.key]);
      expect(f.replies).toHaveLength(1);
      f.state.place = "off";
      expect(yield* f.router.sync(questions, [])).toEqual({ hidden: new Set(), withChief: [] });
    }).pipe(Effect.provide(base)),
);

it.effect("leaves a chat with the person once Dispatch identifies it as a protected copy", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const thread = liveThreadShell(ThreadId.make("driver"), { activeRunId: null });
    const { openQuestions } = recordAsks(
      { openQuestions: [], dismissedQuestionKeys: [], possibleQuestionAt: null },
      detectAsks("**Needs your call — 1. Approve?**"),
      { runId: RunId.make("one"), completedAt: thread.createdAt, answered: false },
    );
    yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
      id: EventId.make("created"),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: thread.createdAt,
      payload: { ...thread, lastVisitedAt: null, openQuestions },
    });
    yield* f.sync;
    const ref = f.sent[0]!.input.ref as ChiefWorkRef;
    const q = { ...dispatch, question: openQuestions[0]!.text, places: [thread.id], guarded: true };
    expect((yield* f.router.sync([q], [])).withChief).toEqual([]);
    expect(yield* Effect.isFailure(f.router.resolve({ ref, answer: choice }, peer))).toBe(true);
    expect(f.dismissed).toEqual([]);
  }).pipe(Effect.provide(base)),
);

it.effect("reports a final linked refusal without resending the answer every minute", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const ref = { kind: "coordinator-call" as const, id: "call_ship", environmentId: peer };
    yield* f.store.putRecord({
      kind: "question-reply",
      id: "late",
      createdAt: choice.at,
      updatedAt: choice.at,
      status: "pending",
      threadId: null,
      body: { ref, answer: choice },
    });
    f.state.refused = true;
    f.state.canNotify = false;
    yield* f.router.deliverReplies;
    f.state.canNotify = true;
    yield* f.router.deliverReplies;
    expect(f.sent).toHaveLength(1);
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0]?.split("\n\n")).toEqual([
      "An answer was not delivered. The person already decided.",
      expect.stringMatching(/^\[chief-ref\]: <.*call_ship.*>$/),
    ]);
  }).pipe(Effect.provide(base)),
);

it.effect("keeps a card reply until its originating server accepts it", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const body = {
      ref: { kind: "coordinator-call" as const, id: "call_ship", environmentId: peer },
      answer: choice,
    };
    yield* f.store.putRecord({
      kind: "question-reply",
      id: "out",
      createdAt: choice.at,
      updatedAt: choice.at,
      status: "pending",
      threadId: null,
      body,
    });
    f.state.reachable = false;
    yield* f.router.deliverReplies;
    f.state.reachable = true;
    yield* f.router.deliverReplies;
    yield* f.router.deliverReplies;
    expect(f.sent).toEqual(
      Array.from({ length: 2 }, () => ({ name: "chief_receive_answer", input: body })),
    );
  }).pipe(Effect.provide(base)),
);
