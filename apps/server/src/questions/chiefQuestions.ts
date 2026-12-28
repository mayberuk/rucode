import {
  ChiefError,
  ChiefReceiveAnswerResult,
  ChiefReceiveQuestionParameters,
  ChiefReceiveQuestionResult,
  CommandId,
  CoordinatorCallId,
  MessageId,
  QuestionInboxError,
  ThreadId,
  isListedThreadLineage,
  type ChiefAnswerCoordinatorParameters,
  type ChiefCard,
  ChiefReceiveAnswerParameters,
  type ChiefWorkRef,
  type CoordinatorCall,
  type EnvironmentId,
  type QuestionInboxItem,
  type QuestionInboxState,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Stream from "effect/Stream";

import * as Services from "../chief/services.ts";
import * as Calls from "../coordinator/CoordinatorCalls.ts";
import { truncate } from "../coordinator/CoordinatorGrant.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { answerAsDelegate, type DpQuestion } from "./dpQuestions.ts";
import { plainQuestion } from "./plainQuestion.ts";

type Question = typeof ChiefReceiveQuestionParameters.Type;
type Reply = typeof ChiefReceiveAnswerParameters.Type;
interface DeliveryBatch {
  readonly to: EnvironmentId | undefined;
  readonly offline?: Effect.Effect<ReadonlySet<EnvironmentId>> | undefined;
  unreachable?: boolean;
}
const PREFIX = "chief:";
const isQuestion = Schema.is(ChiefReceiveQuestionParameters);
const isCallId = Schema.is(CoordinatorCallId);
const encodeQuestion = Schema.encodeEffect(Schema.fromJsonString(ChiefReceiveQuestionParameters));
const encodeReply = Schema.encodeEffect(Schema.fromJsonString(ChiefReceiveAnswerParameters));
const copyKey = (threadId: string, text: string) => JSON.stringify([threadId, text]);
const RETRY_MS = 15 * 60_000;
const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;
const keyOf = (ref: ChiefWorkRef) => JSON.stringify([ref.environmentId, ref.kind, ref.id, ref.url]);
const failed = () =>
  new ChiefError({ reason: "delivery-failed", detail: "Could not deliver the answer." });
const closed = () =>
  new ChiefError({ reason: "closed", detail: "This question is no longer with Chief." });
const now = Effect.map(DateTime.now, DateTime.formatIso);
const optionOf = ({
  key,
  label,
  effect,
}: {
  key: string;
  label: string;
  effect?: string | null | undefined;
}) => ({
  key,
  label: truncate(label, 40),
  means: [truncate(effect || label, 280)],
});

export const item = (card: ChiefCard, askedBy: ThreadId | null): QuestionInboxItem => ({
  id: PREFIX + card.id,
  source: "call",
  question: card.text,
  why: truncate(card.why, 500),
  initiative: null,
  options: card.options.map(({ key, label, means }) => ({
    key,
    label,
    effect: truncate(means.join(" "), 500),
  })),
  final: true,
  protected: card.irreversible,
  estimateUsd: null,
  raisedAt: card.askedAt,
  endsAt: null,
  parkedAt: null,
  threads: [],
  threadCount: 0,
  ...(askedBy ? { askedBy } : {}),
  earlier: null,
  changed: null,
  wouldPick: card.otherwise?.optionKey ?? null,
  pending: null,
  progress: null,
});

export const isChiefCard = (id: string) => id.startsWith(PREFIX);
export const answerCard = Effect.fn("ChiefQuestions.answerCard")(function* (
  cards: Services.ChiefCards["Service"] | undefined,
  id: string,
  optionKey: string,
) {
  if (!cards) return yield* new QuestionInboxError({ reason: "not-found" });
  const card = yield* cards
    .answer({ cardId: id.slice(PREFIX.length), answer: { kind: "option", optionKey, text: null } })
    .pipe(
      Effect.mapError(
        (error) => new QuestionInboxError({ reason: "refused", detail: error.detail }),
      ),
    );
  if (!card.answer) return yield* new QuestionInboxError({ reason: "closed" });
});

export const make = Effect.gen(function* () {
  const directory = Option.getOrUndefined(yield* Effect.serviceOption(Services.ChiefDirectory));
  const chief = Option.getOrUndefined(yield* Effect.serviceOption(Services.ChiefService));
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  if (!directory || !chief || !environment) return;
  const here = yield* environment.getEnvironmentId;
  const peers = Option.getOrUndefined(yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient));
  const wake = Option.getOrUndefined(yield* Effect.serviceOption(WakeScheduler.WakeDelivery));
  const threads = Option.getOrUndefined(yield* Effect.serviceOption(ThreadManagementService));
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks));
  const calls = yield* Calls.CoordinatorCalls;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const dp = yield* Effect.context<Effect.Services<ReturnType<typeof answerAsDelegate>>>();
  const lock = yield* KeyedLock.make<string>();
  const target = directory.find.pipe(
    Effect.map((place) => (place?.place === "here" ? here : place?.environmentId)),
    Effect.orElseSucceed(() => undefined),
  );

  const receiveQuestion = Effect.fn("ChiefQuestions.receiveQuestion")(function* (input: Question) {
    yield* chief.tell(
      yield* encodeQuestion(input).pipe(Effect.mapError(failed)),
      "question:" + keyOf(input.ref),
    );
  });
  const send = Effect.fn("ChiefQuestions.send")(function* (to: EnvironmentId, question: Question) {
    if (to === here) return yield* receiveQuestion(question);
    if (!peers) return yield* Services.notAvailable();
    yield* peers
      .call({
        environmentId: to,
        tool: "chief_receive_question",
        arguments: question,
        limits,
        success: ChiefReceiveQuestionResult,
      })
      .pipe(Effect.timeout("10 seconds"));
  });

  const offer = Effect.fn("ChiefQuestions.offer")(function* (
    batch: DeliveryBatch,
    question: Question,
  ) {
    const { to, offline } = batch;
    const id = keyOf(question.ref);
    const last = Option.getOrUndefined(yield* store.getRecord("question-route", id));
    if (last?.status === "returned") return "person";
    if (last?.body.answer) return "answered";
    if (last?.status === "sent" && last.body.target === to) return "sent";
    if (!last && !to) return "person";
    const at = yield* now;
    const expired = last && Date.parse(at) - Date.parse(last.createdAt) >= RETRY_MS;
    if (
      !to &&
      !expired &&
      last?.status === "queued" &&
      offline &&
      (yield* offline).has(last.body.target)
    ) {
      return "queued";
    }
    if (!to || (last && (last.body.target !== to || expired))) {
      if (last) yield* store.putRecord({ ...last, status: "returned", updatedAt: at });
      return "person";
    }
    if (!isQuestion(question)) return "person";
    const sent = !batch.unreachable && (yield* Effect.isSuccess(send(to, question)));
    if (!sent && to !== here) batch.unreachable = true;
    const status = sent ? "sent" : to === here ? "returned" : "queued";
    yield* store.putRecord({
      kind: "question-route",
      id,
      status,
      threadId: null,
      createdAt: last?.createdAt ?? at,
      updatedAt: at,
      body: { target: to },
    });
    return status;
  });

  const pendingCalls = new Set<CoordinatorCallId>();
  const routeCall = Effect.fn("ChiefQuestions.routeCall")(
    function* (call: CoordinatorCall, batch: DeliveryBatch) {
      const status = yield* offer(batch, {
        ref: { kind: "coordinator-call", environmentId: here, id: call.id },
        from: "Coordinator",
        text: call.question,
        why: call.why.map((reason) => reason.text).join("\n"),
        options: call.options.map(optionOf),
        irreversible: !call.reverse.reversible,
      });
      if (status === "queued") pendingCalls.add(call.id);
      else pendingCalls.delete(call.id);
      const waiting = status === "sent";
      return (call.waitsForChief === true) === waiting
        ? call
        : yield* calls.setWaitingForChief(call.id, waiting);
    },
    (effect, call) =>
      lock.withLock(keyOf({ kind: "coordinator-call", environmentId: here, id: call.id }), effect),
  );
  calls.routeQuestions((call) =>
    target.pipe(
      Effect.flatMap((to) => routeCall(call, { to })),
      Effect.orElseSucceed(() => call),
    ),
  );

  const resolve = Effect.fn("ChiefQuestions.resolve")(
    function* ({ ref, answer }: Reply, from: EnvironmentId) {
      const id = keyOf(ref);
      const record = Option.getOrUndefined(
        yield* store.getRecord("question-route", id).pipe(Effect.mapError(failed)),
      );
      if (
        ref.environmentId !== here ||
        record?.body.target !== from ||
        record.status === "returned"
      )
        return yield* closed();
      if (record.status === "answered" && record.body.answer) return record.body.answer;
      const first = record.body.answer ?? answer;
      if (record.status !== "sent" || (!record.body.answer && (yield* target) !== from))
        return yield* closed();
      if (
        first.kind === "option"
          ? !first.optionKey
          : first.kind !== "typed" || first.optionKey !== null || !first.text?.trim()
      ) {
        return yield* new ChiefError({
          reason: "invalid-answer",
          detail: "Choose an option or write an answer.",
        });
      }
      const save = (status: string) =>
        store
          .putRecord({ ...record, status, body: { ...record.body, answer: first } })
          .pipe(Effect.mapError(failed));
      let threadId: ThreadId | null;
      switch (ref.kind) {
        case "coordinator-call": {
          if (!isCallId(ref.id)) return yield* closed();
          if (!record.body.answer) {
            yield* store
              .inTransaction(
                calls.answerFromChief(ref.id, first).pipe(Effect.andThen(save("sent"))),
              )
              .pipe(Effect.mapError(failed));
          }
          threadId = Option.getOrNull(
            yield* store.getSetting("coordinatorThreadId").pipe(Effect.mapError(failed)),
          );
          break;
        }
        case "thread": {
          threadId = ThreadId.make(ref.id);
          const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(failed));
          if (!thread?.openQuestions?.some((q) => ref.url === chatKey(q))) {
            if (!record.body.answer) return yield* closed();
            yield* save("answered");
            return first;
          }
          yield* save("sent");
          break;
        }
        case "dispatch-question": {
          if (!first.optionKey) return yield* closed();
          yield* answerAsDelegate(ref.id, first.optionKey).pipe(
            Effect.provideContext(dp),
            Effect.catch(() =>
              store
                .putRecord({ ...record, status: "returned" })
                .pipe(Effect.mapError(failed), Effect.andThen(Effect.fail(failed()))),
            ),
          );
          threadId = null;
          break;
        }
        default:
          return yield* closed();
      }
      if (threadId) {
        if (!wake) return yield* Services.notAvailable();
        const text = yield* encodeReply({ ref, answer: first }).pipe(Effect.mapError(failed));
        yield* wake
          .deliver({
            threadId,
            messageId: MessageId.make("chief-reply:" + id),
            text: "Answer from Chief\n" + text,
            retryRejected: true,
          })
          .pipe(Effect.mapError(failed));
      }
      if (threadId && ref.kind === "thread" && threads) {
        const current = yield* projections.findThread(threadId).pipe(Effect.mapError(failed));
        const asked = current?.openQuestions?.find((q) => ref.url === chatKey(q));
        if (asked)
          yield* threads
            .dispatch({
              type: "thread.question.dismiss",
              commandId: CommandId.make("chief-dismiss:" + id),
              threadId,
              questionKey: asked.key,
            })
            .pipe(Effect.mapError(failed));
      }
      yield* save("answered");
      return first;
    },
    (effect, reply) => lock.withLock(keyOf(reply.ref), effect),
  );

  const answer = Effect.fn("ChiefQuestions.answer")(function* (reply: Reply) {
    if (reply.ref.environmentId === here) return yield* resolve(reply, here);
    if (!peers) return yield* Services.notAvailable();
    const result = yield* peers
      .call({
        environmentId: reply.ref.environmentId,
        tool: "chief_receive_answer",
        arguments: reply,
        limits,
        success: ChiefReceiveAnswerResult,
      })
      .pipe(Effect.timeout("10 seconds"), Effect.mapError(failed));
    return result.answer ?? reply.answer;
  });
  const answerCoordinator = Effect.fn("ChiefQuestions.answerCoordinator")(function* (
    input: typeof ChiefAnswerCoordinatorParameters.Type,
  ) {
    return yield* answer({
      ref: input.ref,
      answer: { ...input.answer, by: "chief", at: yield* now },
    });
  });

  const deliverReplies = Effect.gen(function* () {
    const pending = yield* store.listRecords({
      kind: "question-reply",
      status: "pending",
      limit: -1,
    });
    for (const row of pending) {
      yield* answer(row.body).pipe(
        Effect.andThen(store.removeRecord("question-reply", row.id)),
        Effect.catch((error) =>
          Effect.logWarning("Could not return a card answer", { reason: error._tag }),
        ),
      );
    }
  }).pipe(Effect.ignore({ log: true }));

  const sync = Effect.fn("ChiefQuestions.sync")(function* (
    questions: readonly DpQuestion[],
    waiting: readonly CoordinatorCall[],
  ) {
    const to = yield* target;
    const hidden = new Set<string>();
    const withChief: Array<NonNullable<QuestionInboxState["withChief"]>[number]> = [];
    const open = new Set(waiting.map((call) => call.id));
    for (const id of pendingCalls) if (!open.has(id)) pendingCalls.delete(id);
    const offline =
      links && !to
        ? yield* Effect.cached(
            links.list.pipe(
              Effect.map(
                (listed) =>
                  new Set(
                    listed
                      .filter(
                        (link) => link.status === "unreachable" && link.access === "full-access",
                      )
                      .map((link) => link.environmentId),
                  ),
              ),
              Effect.orElseSucceed(() => new Set<EnvironmentId>()),
            ),
          )
        : undefined;
    const batch = { to, offline };
    for (const call of waiting) yield* routeCall(call, batch);
    if (!to) return { hidden, withChief };
    const handOver = (question: Question) =>
      lock.withLock(keyOf(question.ref), offer(batch, question));
    const copies = new Set<string>();
    for (const q of questions) {
      if (q.for !== "person" || q.pending || plainQuestion(q).later) continue;
      const status = yield* handOver({
        ref: { environmentId: here, kind: "dispatch-question", id: q.id },
        from: "Dispatch",
        text: q.question,
        why: q.why ?? "",
        options: q.options.map(optionOf),
        irreversible: q.protected !== null || q.guarded,
      });
      if (status === "sent" && !q.guarded && !q.protected && !q.decision) {
        hidden.add(q.id);
        for (const place of q.places) copies.add(copyKey(place, q.question));
      }
    }
    const local = yield* chief.current.pipe(Effect.orElseSucceed(() => null));
    const active = yield* projections.listActiveThreads(undefined, true);
    for (const thread of active) {
      if (thread.id === local?.threadId || !isListedThreadLineage(thread.lineage)) continue;
      const shell = yield* projections.getThreadShell(thread.id);
      for (const q of shell?.openQuestions ?? []) {
        if (q.key.startsWith("call-")) continue;
        const text = q.text ?? q.summary;
        if (
          copies.has(copyKey(thread.id, text)) ||
          (yield* handOver({
            ref: { kind: "thread", environmentId: here, id: thread.id, url: chatKey(q) },
            from: truncate(thread.title, 120),
            text,
            why: "",
            options: [],
            irreversible: false,
          })) === "sent"
        )
          withChief.push({ threadId: thread.id, key: q.key });
      }
    }
    return { hidden, withChief };
  });
  const changes = (yield* store.subscribeRecordChanges).pipe(
    Stream.filter((kind) => kind === "question-reply"),
  );
  return {
    receiveQuestion,
    resolve,
    answerCoordinator,
    sync,
    deliverReplies,
    changes,
    pendingCalls,
  };
});

function chatKey(q: { key: string; firstAskedAt: DateTime.Utc }) {
  return "question:" + q.key + ":" + DateTime.toEpochMillis(q.firstAskedAt);
}
