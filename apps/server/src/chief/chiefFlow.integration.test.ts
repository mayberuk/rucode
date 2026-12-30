import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChiefReceiveAnswerParameters,
  ChiefReceiveQuestionParameters,
  ChiefWorkStateParameters,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ChiefAskParameters,
  type ChiefCard,
  type ChiefWorkRef,
  type RaiseCallParameters,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
import { decodeAnswer } from "../coordinator/CoordinatorGrant.testkit.ts";
import * as Wake from "../coordinator/WakeScheduler.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Questions from "../questions/chiefQuestions.ts";
import * as Cards from "./ChiefCards.ts";
import * as Directory from "./ChiefDirectory.ts";
import * as Records from "./ChiefRecords.ts";
import * as Chief from "./ChiefService.ts";
import * as Work from "./WorkState.ts";
import { chief, coordinator, server } from "./chiefFlow.testkit.ts";
import { ChiefCards, ChiefService, WorkState } from "./services.ts";

const desk = EnvironmentId.make("desk");
const box = EnvironmentId.make("box");
const at = "2026-12-01T00:00:00.000Z";
const question = "Ship today?";
const decodeQuestion = Schema.decodeUnknownEffect(ChiefReceiveQuestionParameters);
const decodeWork = Schema.decodeUnknownEffect(ChiefWorkStateParameters);
const decodeReply = Schema.decodeUnknownEffect(ChiefReceiveAnswerParameters);

const services = (
  local: ReturnType<typeof server>,
  call: PeerMcpClient["Service"]["call"],
  toChief?: Queue.Queue<string>,
) =>
  Chief.layer.pipe(
    Layer.provideMerge(
      toChief
        ? Cards.layer.pipe(
            Layer.provide(
              Layer.succeed(Wake.WakeDelivery, {
                deliver: ({ text }) => Queue.offer(toChief, text).pipe(Effect.asVoid),
              }),
            ),
          )
        : Cards.layer,
    ),
    Layer.provideMerge(Layer.mergeAll(Records.layer, Directory.layer, Work.layer)),
    Layer.provideMerge(
      Layer.merge(
        Layer.succeed(PeerMcpClient, { call, diagnose: () => Effect.die("unexpected probe") }),
        Layer.succeed(CoordinatorDirectory, {
          chiefs: Effect.succeed([{ environmentId: desk, createdAt: at }]),
          peers: Effect.succeed([]),
          resolveFor: () => Effect.succeed({ kind: "none", unreachable: [] }),
        }),
      ),
    ),
    Layer.provideMerge(local.layer),
    // Two logins in one test must not share a memoized service.
    Layer.fresh,
  );

const router = Questions.make.pipe(
  Effect.map((result) => {
    if (!result) throw new Error("Missing Chief question router");
    return result;
  }),
);

/** What a login answers to `chief_work_state`, as its handler shapes it. */
const workState = Effect.fn("test.workState")(function* (
  work: WorkState["Service"],
  request: Parameters<PeerMcpClient["Service"]["call"]>[0],
) {
  const { ref, more = [] } = yield* decodeWork(request.arguments).pipe(Effect.orDie);
  const [first, ...rest] = (yield* work.read([ref, ...more]).pipe(Effect.orDie)).map(
    ({ known, fingerprint, ended, answered }) => ({
      fingerprint: known ? fingerprint : null,
      ...(known && ended !== null ? { ended } : {}),
      ...(answered ? { answered } : {}),
    }),
  );
  return yield* decodeAnswer(request.success, { ...first!, more: rest });
});

const source = { kind: "repo" as const, ref: "notes", label: "notes" };
const decision: typeof RaiseCallParameters.Type = {
  class: "direction",
  threadId: null,
  question,
  outsideGrantReason: "Timing needs a decision.",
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
};

const build = ThreadId.make("build");
const pullRequestUrl = "https://example.com/org/project/pull/1";
const chatRef = (environmentId: EnvironmentId, id = build): ChiefWorkRef => ({
  environmentId,
  kind: "thread",
  id,
});
const pullRequestRef = (environmentId: EnvironmentId): ChiefWorkRef => ({
  environmentId,
  kind: "pull-request",
  id: "pr",
  url: pullRequestUrl,
});
const askAbout = (...refs: ChiefWorkRef[]): typeof ChiefAskParameters.Type => ({
  workspaceId: null,
  from: "Build",
  short: "Ship?",
  text: question,
  why: "The checks passed.",
  options: [
    { key: "yes", label: "Ship", means: ["release"] },
    { key: "no", label: "Wait", means: ["hold"] },
  ],
  otherwise: null,
  askAgainAt: "2027-01-01T00:00:00.000Z",
  irreversible: false,
  refs,
  always: null,
});

let sent = 0;
const send = Effect.fn("test.send")(function* (threadId: ThreadId, createdBy: "user" | "agent") {
  const id = `${createdBy}-${++sent}`;
  yield* (yield* OrchestratorV2).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text: id,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy,
    creationSource: createdBy === "user" ? "web" : "server",
  });
});

const syncPullRequest = Effect.fn("test.syncPullRequest")(function* (
  state: "open" | "closed" | "merged",
  headSha: string,
) {
  const thread = yield* (yield* ProjectionStoreV2).getThread(build);
  const time = yield* DateTime.now;
  const at = DateTime.formatIso(time);
  yield* (yield* EventSinkV2).write({
    events: [
      {
        id: EventId.make(`sync-${++sent}`),
        threadId: build,
        type: "thread.pull-request-synced",
        occurredAt: time,
        payload: {
          ...thread,
          pullRequests: [
            {
              host: "example.com",
              repository: "org/project",
              number: 1,
              url: pullRequestUrl,
              source: "manual",
              linkedAt: at,
              stack: null,
              snapshot: {
                state,
                headSha,
                title: "Build",
                headBranch: "build",
                baseBranch: "main",
                isDraft: false,
                updatedAt: at,
                syncedAt: at,
              },
            },
          ],
        },
      },
    ],
  });
});

// As long as real ones get.
const approvalId = "approval".padEnd(376, "-");
const askForApproval = Effect.fn("test.askForApproval")(function* (
  status: "pending" | "resolved" | "expired" | "cancelled",
) {
  const time = yield* DateTime.now;
  yield* (yield* EventSinkV2).write({
    events: [
      {
        id: EventId.make(`approval-${++sent}`),
        threadId: build,
        type: "runtime-request.updated",
        occurredAt: time,
        payload: {
          id: RuntimeRequestId.make(approvalId),
          nodeId: NodeId.make("node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: { type: "message" },
          createdAt: time,
          resolvedAt: status === "pending" ? null : time,
        },
      },
    ],
  });
});

/** Chief on `desk`, and a second login `box` that it reads over the link. */
const twoLogins = Effect.gen(function* () {
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const db = (yield* Path.Path).join(cwd, "chief.sqlite");
  const remote = server(cwd, box);
  const there = yield* Layer.build(Work.layer.pipe(Layer.provideMerge(remote.layer), Layer.fresh));
  const boxWork = yield* WorkState.pipe(Effect.provideContext(there));
  const link = { silent: false };
  const call: PeerMcpClient["Service"]["call"] = (request) =>
    Effect.gen(function* () {
      expect([request.environmentId, request.tool]).toEqual([box, "chief_work_state"]);
      if (link.silent)
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "no reply",
        });
      return yield* workState(boxWork, request);
    });
  const local = server(cwd, desk, db);
  const toChief = yield* Queue.unbounded<string>();
  const here = yield* Layer.build(services(local, call, toChief));
  yield* local.create(chief).pipe(Effect.provideContext(here));
  for (const side of [
    { server: local, context: here },
    { server: remote, context: there },
  ])
    yield* side.server.create(build).pipe(Effect.provideContext(side.context));
  return {
    cwd,
    db,
    link,
    local,
    remote,
    here,
    there,
    call,
    toChief,
  };
});

/** Watches for a saved card before the action that should save it, since delivery is not timed. */
const nextCard = (cards: ChiefCards["Service"], matches: (card: ChiefCard) => boolean) =>
  cards.changes.pipe(
    Stream.filter(matches),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
const ended = (card: ChiefCard) => card.status === "overtaken";

it.effect("keeps a question open and Chief asleep while the linked chats work for an hour", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    const sides = [logins.here, logins.there];
    for (const context of sides)
      yield* syncPullRequest("open", "sha-start").pipe(Effect.provideContext(context));
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    yield* cards.ask(askAbout(chatRef(desk), pullRequestRef(desk)));
    yield* cards.ask(askAbout(chatRef(box), pullRequestRef(box)));
    const saved: ChiefCard["status"][] = [];
    yield* cards.changes.pipe(
      Stream.runForEach((card) => Effect.sync(() => saved.push(card.status))),
      Effect.forkChild({ startImmediately: true }),
    );
    for (let i = 0; i < 12; i++) {
      for (const context of sides) {
        yield* send(build, "agent").pipe(Effect.provideContext(context));
        yield* syncPullRequest("open", `sha-${i}`).pipe(Effect.provideContext(context));
      }
      yield* TestClock.adjust("5 minutes");
    }
    expect((yield* cards.open).map((card) => [card.status, card.checking])).toEqual([
      ["open", undefined],
      ["open", undefined],
    ]);
    // Ending the chats comes after all their progress, so nothing earlier is still unread.
    for (const context of sides) {
      const over = yield* nextCard(cards, ended);
      yield* syncPullRequest("merged", "sha-end").pipe(Effect.provideContext(context));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(over);
    }
    expect(saved).toEqual(["overtaken", "overtaken"]);
    expect(yield* Queue.size(logins.toChief)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const until = "2027-01-01T00:00:00.000Z";
const message = (threadId: ThreadId, createdBy: "user" | "agent") =>
  send(threadId, createdBy).pipe(Effect.andThen(TestClock.adjust("1 second")));

it.effect.each([
  { ending: "dropped", type: "thread.delete" as const },
  { ending: "archived", type: "thread.archive" as const },
  { ending: "settled", type: "thread.settle" as const },
])("removes a question within ten seconds of its chat being $ending, on either login", ({ type }) =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    yield* cards.ask(askAbout(chatRef(desk)));
    yield* cards.ask(askAbout(chatRef(box)));
    for (const [context, left] of [
      [logins.here, 1],
      [logins.there, 0],
    ] as const) {
      const over = yield* nextCard(cards, ended);
      yield* Effect.gen(function* () {
        yield* (yield* OrchestratorV2).dispatch({
          type,
          commandId: CommandId.make(`${type}-${++sent}`),
          threadId: build,
        });
      }).pipe(Effect.provideContext(context));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(over);
      expect(yield* cards.open).toHaveLength(left);
    }
    expect(yield* Queue.size(logins.toChief)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["merged", "closed"] as const)(
  "removes a question within ten seconds of its pull request being %s, on either login",
  (state) =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      for (const context of [logins.here, logins.there])
        yield* syncPullRequest("open", "sha").pipe(Effect.provideContext(context));
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      yield* cards.ask(askAbout(chatRef(desk), pullRequestRef(desk)));
      yield* cards.ask(askAbout(chatRef(box), pullRequestRef(box)));
      for (const [context, left] of [
        [logins.here, 1],
        [logins.there, 0],
      ] as const) {
        yield* TestClock.adjust("1 second");
        const over = yield* nextCard(cards, ended);
        yield* syncPullRequest(state, "sha").pipe(Effect.provideContext(context));
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(over);
        expect(yield* cards.open).toHaveLength(left);
      }
      expect(yield* Queue.size(logins.toChief)).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "removes a question within ten seconds of the chat's own request being answered, on either login",
  () =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      for (const context of [logins.here, logins.there])
        yield* askForApproval("pending").pipe(Effect.provideContext(context));
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      yield* cards.ask(askAbout(chatRef(desk)));
      yield* cards.ask(askAbout(chatRef(box)));
      yield* TestClock.adjust("10 seconds");
      expect((yield* cards.open).map(({ checking }) => checking)).toEqual([undefined, undefined]);
      for (const [context, left] of [
        [logins.here, 1],
        [logins.there, 0],
      ] as const) {
        const over = yield* nextCard(cards, ended);
        yield* askForApproval("resolved").pipe(Effect.provideContext(context));
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(over);
        expect(yield* cards.open).toHaveLength(left);
      }
      expect(yield* Queue.size(logins.toChief)).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(
  [desk, box].flatMap((environmentId) => [
    { environmentId, status: "expired" as const },
    { environmentId, status: "cancelled" as const },
  ]),
)(
  "marks a question whose chat request was $status without an answer, on $environmentId",
  ({ environmentId, status }) =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      const context = environmentId === desk ? logins.here : logins.there;
      yield* askForApproval("pending").pipe(Effect.provideContext(context));
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      yield* cards.ask(askAbout(chatRef(environmentId)));
      yield* TestClock.adjust("10 seconds");
      const saved = yield* nextCard(cards, () => true);
      yield* askForApproval(status).pipe(Effect.provideContext(context));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(saved);
      expect(yield* cards.open).toMatchObject([{ status: "open", checking: true }]);
      expect(yield* Queue.take(logins.toChief)).toContain("confirm or withdraw");
    }).pipe(Effect.provide(NodeServices.layer)),
);

const writtenKey = "495f0d454e96ac9f";
const reply = Effect.fn("test.reply")(function* (asks: boolean) {
  const thread = yield* (yield* ProjectionStoreV2).getThread(build);
  const time = yield* DateTime.now;
  yield* (yield* EventSinkV2).write({
    events: [
      {
        id: EventId.make(`written-${++sent}`),
        threadId: build,
        type: "thread.metadata-updated",
        occurredAt: time,
        payload: {
          ...thread,
          openQuestions: asks
            ? [
                {
                  key: writtenKey,
                  summary: "Ship?",
                  text: "Ship?",
                  kind: "needs-your-call",
                  runId: RunId.make("turn"),
                  firstAskedAt: time,
                },
              ]
            : [],
        },
      },
    ],
  });
});
const takeOver = Effect.gen(function* () {
  yield* (yield* OrchestratorV2).dispatch({
    type: "thread.question.dismiss",
    commandId: CommandId.make(`take-over-${++sent}`),
    threadId: build,
    questionKey: writtenKey,
    takenOver: true,
  });
});

it.effect.each([
  { name: "Chief taking over", environmentId: desk, leave: takeOver },
  { name: "Chief taking over", environmentId: box, leave: takeOver },
  { name: "a later reply dropping", environmentId: desk, leave: reply(false) },
  { name: "a later reply dropping", environmentId: box, leave: reply(false) },
])(
  "keeps a question unmarked and Chief asleep after $name the chat's written one, on $environmentId",
  ({ environmentId, leave }) =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      const context = environmentId === desk ? logins.here : logins.there;
      yield* reply(true).pipe(Effect.provideContext(context));
      const pending = Effect.gen(function* () {
        return (yield* (yield* ProjectionStoreV2).getThreadShell(build))?.pendingRuntimeRequest;
      }).pipe(Effect.provideContext(context));
      expect((yield* pending)?.id).toContain(writtenKey);
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      yield* cards.ask(askAbout(chatRef(environmentId)));
      const saved = yield* nextCard(cards, () => true);
      yield* leave.pipe(Effect.provideContext(context));
      expect(yield* pending).toBeNull();
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(saved);
      const open = yield* cards.open;
      expect(open.map(({ status, checking }) => [status, checking])).toEqual([["open", undefined]]);
      expect(yield* Queue.size(logins.toChief)).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([desk, box])(
  "removes a question when the person writes back to the chat's written one, on %s",
  (environmentId) =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      const context = environmentId === desk ? logins.here : logins.there;
      yield* reply(true).pipe(Effect.provideContext(context));
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      yield* cards.ask(askAbout(chatRef(environmentId)));
      const over = yield* nextCard(cards, ended);
      yield* message(build, "user").pipe(Effect.provideContext(context));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(over);
      expect(yield* cards.open).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reopens an answered question although the chat's own request was answered since", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    yield* askForApproval("pending").pipe(Effect.provideContext(logins.here));
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    const { id: cardId } = yield* cards.ask(askAbout(chatRef(desk)));
    yield* cards.answer({ cardId, answer: { kind: "option", optionKey: "yes", text: null } });
    yield* askForApproval("resolved").pipe(Effect.provideContext(logins.here));
    expect(yield* cards.changeAnswer({ cardId })).toMatchObject({ status: "open", answer: null });
    yield* TestClock.adjust("10 seconds");
    expect(yield* cards.open).toHaveLength(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "removes a question within ten seconds of its coordinator decision being made, on either login",
  () =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      const raised = [];
      for (const [server, context, environmentId] of [
        [logins.local, logins.here, desk],
        [logins.remote, logins.there, box],
      ] as const) {
        const { call } = yield* Effect.gen(function* () {
          yield* server.create(coordinator);
          return yield* (yield* CoordinatorCalls).raise(
            { kind: "thread", threadId: coordinator },
            decision,
          );
        }).pipe(Effect.provideContext(context));
        yield* cards.ask(
          askAbout(chatRef(environmentId), {
            environmentId,
            kind: "coordinator-call",
            id: call.id,
          }),
        );
        raised.push({ context, id: call.id });
      }
      yield* TestClock.adjust("10 seconds");
      expect(yield* cards.open).toHaveLength(2);
      for (const [index, { context, id }] of raised.entries()) {
        const over = yield* nextCard(cards, ended);
        yield* Effect.gen(function* () {
          yield* (yield* CoordinatorCalls).decide({ kind: "person" }, id, {
            action: "approve",
            option: "wait",
          });
        }).pipe(Effect.provideContext(context));
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(over);
        expect(yield* cards.open).toHaveLength(1 - index);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([desk, box])(
  "tells Chief once when the person writes in the chat on %s, until Chief confirms",
  (environmentId) =>
    Effect.gen(function* () {
      const logins = yield* twoLogins;
      const context = environmentId === desk ? logins.here : logins.there;
      const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
      const { id: cardId } = yield* cards.ask({
        ...askAbout(chatRef(environmentId)),
        otherwise: { optionKey: "no", at: "1970-01-01T01:00:00.000Z" },
        askAgainAt: null,
      });
      const write = Effect.gen(function* () {
        const saved = yield* nextCard(cards, () => true);
        yield* message(build, "user").pipe(Effect.provideContext(context));
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(saved);
      });
      yield* TestClock.adjust("10 seconds");
      yield* write;
      expect(yield* cards.open).toMatchObject([{ status: "open", checking: true }]);
      expect(yield* Queue.take(logins.toChief)).toContain("confirm or withdraw");
      yield* write;
      expect(yield* Queue.size(logins.toChief)).toBe(0);
      // The automatic answer waits while nobody knows whether the question stands.
      yield* TestClock.adjust("2 hours");
      yield* cards.later({ cardId, until });
      const confirmed = yield* cards.confirm({ cardId });
      expect(confirmed).toMatchObject({ status: "later", answer: null });
      expect(confirmed.checking).toBeUndefined();
      yield* cards.bringBack({ cardId });
      // Confirmed past its deadline, the automatic answer may act, so give the next question none.
      yield* TestClock.adjust("1 second");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("tells Chief again when the person writes after Chief confirmed", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    const { id: cardId } = yield* cards.ask(askAbout(chatRef(desk)));
    for (let i = 0; i < 2; i++) {
      const marked = yield* nextCard(cards, (card) => card.checking === true);
      yield* message(build, "user").pipe(Effect.provideContext(logins.here));
      yield* Fiber.join(marked);
      expect(yield* Queue.take(logins.toChief)).toContain("confirm or withdraw");
      expect((yield* cards.confirm({ cardId })).checking).toBeUndefined();
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("marks a question while its login gives no reply, and clears it at the next one", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    const { id: cardId } = yield* cards.ask(askAbout(chatRef(desk), chatRef(box)));
    const reach = (silent: boolean) =>
      Effect.gen(function* () {
        const saved = yield* nextCard(cards, (card) => (card.checking === true) === silent);
        logins.link.silent = silent;
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(saved);
      });
    yield* reach(true);
    expect(yield* cards.open).toMatchObject([{ status: "open", checking: true }]);
    // Chief may confirm, but that cannot make the login reply.
    expect((yield* cards.confirm({ cardId })).checking).toBe(true);
    yield* reach(false);
    expect((yield* cards.open)[0]?.checking).toBeUndefined();
    expect(yield* Queue.size(logins.toChief)).toBe(0);

    // A reply does not clear the mark the person's message set.
    const marked = yield* nextCard(cards, (card) => card.checking === true);
    yield* message(build, "user").pipe(Effect.provideContext(logins.here));
    yield* Fiber.join(marked);
    yield* Queue.take(logins.toChief);
    for (const silent of [true, false]) {
      const saved = yield* nextCard(cards, () => true);
      logins.link.silent = silent;
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(saved);
    }
    expect(yield* cards.open).toMatchObject([{ checking: true }]);
    expect(yield* Queue.size(logins.toChief)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("brings back the questions an earlier version hid, unless their work ended", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    const cards = yield* ChiefCards.pipe(Effect.provideContext(logins.here));
    const stays = yield* cards.ask({
      ...askAbout(chatRef(desk)),
      otherwise: { optionKey: "no", at: "1970-01-01T01:00:00.000Z" },
      askAgainAt: null,
    });
    const aside = yield* cards.ask(askAbout(chatRef(box)));
    yield* logins.local.create(ThreadId.make("done")).pipe(Effect.provideContext(logins.here));
    const over = yield* cards.ask(askAbout(chatRef(desk, ThreadId.make("done"))));
    yield* cards.later({ cardId: aside.id, until });
    yield* Effect.gen(function* () {
      yield* (yield* OrchestratorV2).dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-done"),
        threadId: ThreadId.make("done"),
      });
      const store = yield* Store.CoordinatorStore;
      for (const id of [stays.id, aside.id, over.id]) {
        const row = Option.getOrThrow(yield* store.getRecord("chief-card", id));
        yield* store.putRecord({
          ...row,
          status: "hidden",
          body: { ...row.body, status: "hidden", fingerprints: ["7:old-run:"] },
        });
      }
    }).pipe(Effect.provideContext(logins.here));
    // Past the first one's automatic answer, which must wait until Chief confirms the question.
    yield* TestClock.adjust("2 hours");
    // The person wrote before the update, which an old fingerprint cannot show.
    yield* message(build, "user").pipe(Effect.provideContext(logins.here));
    yield* Queue.clear(logins.toChief);

    const local = server(logins.cwd, desk, logins.db);
    yield* Effect.gen(function* () {
      const restarted = yield* ChiefCards;
      yield* TestClock.adjust("1 second");
      // Waits for the re-read at start, which holds the same lock.
      yield* Effect.flip(restarted.bringBack({ cardId: over.id }));
      const open = yield* restarted.open;
      expect(open).toMatchObject([
        { id: stays.id, status: "open" },
        { id: aside.id, status: "later", laterUntil: until },
      ]);
      expect(open.map((card) => [card.checking, card.answer])).toEqual([
        [true, null],
        [true, null],
      ]);
      const store = yield* Store.CoordinatorStore;
      expect(Option.getOrThrow(yield* store.getRecord("chief-card", over.id)).body.status).toBe(
        "overtaken",
      );
      expect(
        yield* store.listRecords({ kind: "chief-delivery", status: "pending", limit: -1 }),
      ).toEqual([]);
    }).pipe(Effect.provide(services(local, logins.call, logins.toChief)));
    expect(yield* Queue.size(logins.toChief)).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("asks for a chat on a question unless the setting is off", () =>
  Effect.gen(function* () {
    const logins = yield* twoLogins;
    yield* Effect.gen(function* () {
      const cards = yield* ChiefCards;
      const chiefService = yield* ChiefService;
      const unlinked = askAbout();
      expect(yield* Effect.flip(cards.ask(unlinked))).toMatchObject({
        reason: "invalid-card",
        detail: expect.stringContaining("Link the chat"),
      });
      yield* cards.draft({
        from: "Build",
        workspaceId: null,
        short: "Tell",
        draft: { to: "Ops", text: "Shipped" },
        refs: [],
      });
      yield* chiefService.update({ birdsEye: false });
      yield* cards.ask(unlinked);
      const snapshot = Option.getOrThrow(yield* Stream.runHead(chiefService.snapshot));
      expect(snapshot.profile?.birdsEye).toBe(false);
    }).pipe(Effect.provideContext(logins.here));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "returns one linked answer after Chief restarts and the first acknowledgement is lost",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const db = (yield* Path.Path).join(cwd, "chief.sqlite");
      const remote = server(cwd, box);
      let receive: Effect.Success<typeof router>["receiveQuestion"];
      const context = yield* Layer.build(
        services(remote, (request) =>
          Effect.gen(function* () {
            expect([request.environmentId, request.tool]).toEqual([desk, "chief_receive_question"]);
            yield* decodeQuestion(request.arguments).pipe(Effect.flatMap(receive), Effect.orDie);
            return yield* decodeAnswer(request.success, {});
          }),
        ),
      );
      const origin = yield* Effect.gen(function* () {
        yield* remote.create(coordinator);
        return {
          calls: yield* CoordinatorCalls,
          questions: yield* router,
          work: yield* WorkState,
          threads: yield* OrchestratorV2,
        };
      }).pipe(Effect.provideContext(context));

      let replies = 0;
      const link: PeerMcpClient["Service"]["call"] = (request) =>
        Effect.gen(function* () {
          expect(request.environmentId).toBe(box);
          if (request.tool === "chief_work_state") return yield* workState(origin.work, request);
          expect(request.tool).toBe("chief_receive_answer");
          const input = yield* decodeReply(request.arguments).pipe(Effect.orDie);
          const answer = yield* origin.questions.resolve(input, desk).pipe(Effect.orDie);
          if (++replies === 1)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "acknowledgement lost",
            });
          return yield* decodeAnswer(request.success, { answer });
        });

      const local = server(cwd, desk, db);
      yield* Effect.gen(function* () {
        yield* local.create(chief);
        receive = (yield* router).receiveQuestion;
        const { call } = yield* origin.calls.raise(
          { kind: "thread", threadId: coordinator },
          decision,
        );
        expect(call.waitsForChief).toBe(true);
        yield* origin.questions.sync([], [call]);
        const [saved] = yield* (yield* Store.CoordinatorStore).listRecords({
          kind: "question-source",
          status: "waiting",
          limit: -1,
        });
        const { ref, options, ...input } = saved!.body.question!;
        expect(ref).toEqual({ kind: "coordinator-call", environmentId: box, id: call.id });
        expect(input.text).toBe(question);
        const cards = yield* ChiefCards;
        const card = yield* cards.ask({
          ...input,
          short: "Release",
          refs: [chatRef(box, coordinator), ref],
          workspaceId: null,
          options: options.map((option) => ({
            ...option,
            tells: { who: "Coordinator", text: option.label },
          })),
          otherwise: null,
          askAgainAt: "2027-01-01T00:00:00.000Z",
          always: null,
        });
        yield* cards.answer({
          cardId: card.id,
          answer: { kind: "option", optionKey: "wait", text: null },
        });
        expect((yield* origin.threads.getThreadProjection(coordinator)).runs).toHaveLength(0);
      }).pipe(Effect.provide(services(local, link)));

      yield* Effect.gen(function* () {
        const restarted = yield* router;
        yield* restarted.deliverReplies;
        yield* restarted.deliverReplies;
        expect(replies).toBe(2);
        expect(
          yield* (yield* Store.CoordinatorStore).listRecords({ kind: "question-reply", limit: -1 }),
        ).toEqual([]);
      }).pipe(Effect.provide(services(server(cwd, desk, db), link)));
      const { turn } = yield* remote.turn(coordinator).pipe(Effect.provideContext(context));
      expect(turn.message.text).toContain("Wait for review");
      expect((yield* origin.threads.getThreadProjection(coordinator)).runs).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads pre-Chief coordinators and keeps old record queries usable after a Chief write",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = Sqlite.layerFromPath((yield* Path.Path).join(cwd, "legacy.sqlite"));
      const profile = {
        name: "Local",
        scope: { patterns: [], unmatched: true },
        providerInstanceId: "work",
        model: "model-a",
        dailyBudgetUsd: 10,
        createdAt: at,
      };
      const linked = ["Build", "Docs"].map((coordinatorName) => ({
        environmentId: coordinatorName.toLowerCase(),
        coordinatorName,
        matchedBy: "scope",
        createdAt: at,
        releasedAt: null,
      }));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO coordinator_kv VALUES ('setting:coordinatorProfile',${JSON.stringify(profile)},${at})`;
        for (const entry of linked) {
          yield* sql`INSERT INTO coordinator_records VALUES ('remote-oversight',${entry.environmentId},NULL,${entry.environmentId},${at},${at},${JSON.stringify(entry)})`;
        }
      }).pipe(Effect.provide(database));
      yield* Effect.gen(function* () {
        const store = yield* Store.CoordinatorStore;
        expect(Option.getOrThrow(yield* store.getSetting("coordinatorProfile"))).toEqual(profile);
        const rows = yield* store.listRecords({ kind: "remote-oversight", limit: -1 });
        expect(
          rows
            .map((row) => row.body)
            .toSorted((a, b) => a.coordinatorName.localeCompare(b.coordinatorName)),
        ).toEqual(linked);
        yield* store.putRecord({
          kind: "chief-delivery",
          id: "pending",
          threadId: null,
          status: "pending",
          createdAt: at,
          updatedAt: at,
          body: { text: "Review completed" },
        });
        const oldKinds = [
          "call",
          "standing-order",
          "grant-entry",
          "grant-use",
          "watch",
          "creation",
          "wake",
          "rule-fire",
          "rule-state",
          "flag-overlay",
          "dead-letter",
          "remote-oversight",
          "remote-thread",
        ] as const;
        const visible = yield* Effect.forEach(oldKinds, (kind) =>
          store.listRecords({ kind, limit: -1 }),
        );
        expect(visible.flat()).toEqual(rows);
      }).pipe(Effect.provide(Store.layer.pipe(Layer.provide(database))));
    }).pipe(Effect.provide(NodeServices.layer)),
);
