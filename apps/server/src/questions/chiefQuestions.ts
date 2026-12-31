import { CommandId, MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefError,
  ChiefReceiveAnswerResult,
  ChiefReceiveQuestionParameters,
  ChiefReceiveQuestionResult,
  type ChiefAnswerCoordinatorParameters,
  type ChiefCard,
  type ChiefCardAnswer,
  ChiefReceiveAnswerParameters,
  type ChiefWorkRef,
} from "@t3tools/contracts/chief";
import { CoordinatorCallId, type CoordinatorCall } from "@t3tools/contracts/coordinator";
import { QuestionInboxError, type QuestionInboxItem } from "@t3tools/contracts/questionInbox";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Stream from "effect/Stream";

import { hiddenIds } from "../chief/ChiefCards.ts";
import * as Services from "../chief/services.ts";
import { workKey } from "../chief/WorkState.ts";
import * as Calls from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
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
  readonly offline: ReadonlySet<EnvironmentId>;
  readonly previous: EnvironmentId | undefined;
  readonly failed: boolean;
  readonly open: Effect.Effect<readonly ChiefWorkRef[]>;
  unreachable?: boolean;
}
const PREFIX = "chief:";
const isQuestion = Schema.is(ChiefReceiveQuestionParameters);
const isCallId = Schema.is(CoordinatorCallId);
const encodeReply = Schema.encodeEffect(Schema.fromJsonString(ChiefReceiveAnswerParameters));
const RETRY_MS = 15 * 60_000;
/** How long Chief has before a question goes back to the person. */
export const ANSWER_MS = 30 * 60_000;
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(ChiefError));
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

  /** Saves the question for ChiefWatch, which sends Chief one list of them. */
  const receiveQuestion = Effect.fn("ChiefQuestions.receiveQuestion")(
    function* (input: Question) {
      const current = yield* chief.current;
      if (!current?.on) return yield* Services.notAvailable();
      const at = yield* now;
      // Only a chat asks more than one question under the same work.
      const id = input.ref.kind === "thread" ? keyOf(input.ref) : workKey(input.ref);
      const saved = Option.getOrNull(yield* store.getRecord("question-source", id));
      const told = saved?.status === "told" && saved.threadId === current.threadId;
      yield* store.putRecord({
        kind: "question-source",
        id,
        status: told ? "told" : "waiting",
        threadId: told ? current.threadId : null,
        createdAt: saved?.createdAt ?? at,
        updatedAt: at,
        body: { options: input.options, irreversible: input.irreversible, question: input },
      });
    },
    Effect.mapError((error) => (error._tag === "ChiefError" ? error : failed())),
    Effect.asVoid,
  );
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

  const routes = Option.getOrUndefined(
    yield* Effect.serviceOption(CoordinatorDirectory),
  )?.chiefRoutes;
  const batchFor = Effect.gen(function* () {
    const to = yield* target;
    const known = routes && to !== here ? yield* routes : [];
    const offline = new Set(known.filter((r) => r.unreachable).map((r) => r.environmentId));
    if (!to && links && !known.length) {
      for (const link of yield* links.list.pipe(Effect.orElseSucceed(() => [])))
        if (link.status === "unreachable" && link.access === "full-access")
          offline.add(link.environmentId);
    }
    const previous = known.find((r) => r.unreachable && r.wasChief);
    const local = to === here ? yield* directory.here.pipe(Effect.orElseSucceed(() => null)) : null;
    const linked = known.find((r) => r.environmentId === to)?.chief;
    const open = yield* Effect.cached(
      to === here
        ? Effect.all([
            Effect.forEach(["open", "later", "hidden"] as const, (status) =>
              store.listRecords({ kind: "chief-card", status, limit: -1 }),
            ),
            store.listRecords({ kind: "question-reply", status: "pending", limit: -1 }),
          ]).pipe(
            Effect.map(([cards, replies]) => [
              ...cards.flat().flatMap((row) => row.body.refs),
              ...replies.map((row) => row.body.ref),
            ]),
            Effect.orElseSucceed(() => []),
          )
        : Effect.succeed(linked?.openQuestions ?? []),
    );
    return {
      to,
      offline,
      previous: previous?.environmentId,
      open,
      failed: local?.thread.status === "failed" || linked?.failed === true,
    };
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
    const destination = last?.body.target ?? to ?? batch.previous;
    if (!destination || !isQuestion(question)) return "person";
    const at = yield* now;
    const sent = last?.status === "sent";
    const unavailable = !to && offline.has(destination);
    const since = sent ? last.body.unreachableAt : last?.createdAt;
    const expired = since && Date.parse(at) - Date.parse(since) >= RETRY_MS;
    // An outage has its own limit above, and restarts this one when the server is back.
    const overdue =
      sent && !last.body.unreachableAt && Date.parse(at) - Date.parse(last.updatedAt) >= ANSWER_MS;
    const needsPerson =
      (batch.failed || overdue) &&
      !offline.has(destination) &&
      !(yield* batch.open).some((ref) => keyOf(ref) === id);
    if (needsPerson || expired) {
      if (last) yield* store.putRecord({ ...last, status: "returned", updatedAt: at });
      return "person";
    }
    // Forgotten, not returned: the next Chief to be switched on is offered it again.
    if (destination !== to && !unavailable) {
      if (last) yield* store.removeRecord("question-route", id);
      return "person";
    }
    if (sent) {
      if (unavailable !== !!last.body.unreachableAt) {
        yield* store.putRecord({
          ...last,
          updatedAt: at,
          body: { target: destination, ...(unavailable && { unreachableAt: at }) },
        });
      }
      return "sent";
    }
    const delivered =
      !unavailable && !batch.unreachable && (yield* Effect.isSuccess(send(destination, question)));
    if (!delivered && destination !== here) batch.unreachable = true;
    const status = delivered ? "sent" : destination === here ? "returned" : "queued";
    yield* store.putRecord({
      kind: "question-route",
      id,
      status,
      threadId: null,
      createdAt: last?.createdAt ?? at,
      updatedAt: at,
      body: { target: destination },
    });
    return status;
  });

  const pendingCalls = new Set<CoordinatorCallId>();
  const routeCall = Effect.fn("ChiefQuestions.routeCall")(
    function* (call: CoordinatorCall, batch: DeliveryBatch) {
      if (call.dispatchDecision || !call.reverse.reversible) {
        pendingCalls.delete(call.id);
        return call.waitsForChief ? yield* calls.setWaitingForChief(call.id, false) : call;
      }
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
    batchFor.pipe(
      Effect.flatMap((batch) => routeCall(call, batch)),
      Effect.orElseSucceed(() => call),
    ),
  );

  const resolve = Effect.fn("ChiefQuestions.resolve")(
    function* ({ ref, answer }: Reply, from: EnvironmentId) {
      const id = keyOf(ref);
      const record = Option.getOrUndefined(
        yield* store.getRecord("question-route", id).pipe(Effect.mapError(failed)),
      );
      if (ref.environmentId !== here || record?.body.target !== from) return yield* closed();
      if (record.status === "answered" && record.body.answer) return record.body.answer;
      if (ref.kind === "coordinator-call" && !record.body.answer) {
        const current = Option.getOrNull(
          yield* store.getRecord("call", ref.id).pipe(Effect.mapError(failed)),
        )?.body;
        if (
          current?.status === "approved" &&
          current.chosen &&
          current.reviewedAt &&
          !current.answeredIn
        )
          return {
            by: "person",
            kind: "option",
            optionKey: current.chosen,
            text: current.note ?? null,
            at: current.reviewedAt,
          } satisfies ChiefCardAnswer;
        if (!current || current.status !== "waits-for-you") return yield* closed();
      }
      const first = record.body.answer ?? answer;
      if (!record.body.answer) {
        if (record.status !== "sent") return yield* closed();
        const batch = yield* batchFor;
        if (batch.to !== from) {
          if (batch.offline.has(from)) return yield* failed();
          return yield* closed();
        }
      }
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
          .putRecord({ ...record, status, body: { ...record.body, ref, answer: first } })
          .pipe(Effect.mapError(failed));
      let threadId: ThreadId | null;
      switch (ref.kind) {
        case "coordinator-call": {
          if (!isCallId(ref.id)) return yield* closed();
          if (!record.body.answer) {
            yield* store
              .inTransaction(
                calls.answerFromChief(ref.id, first).pipe(Effect.andThen(save("delivering"))),
              )
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "CoordinatorError" && error.reason === "call_transition_refused"
                    ? new ChiefError({ reason: "invalid-answer", detail: error.detail })
                    : failed(),
                ),
              );
          }
          threadId = Option.getOrNull(
            yield* store.getSetting("coordinatorThreadId").pipe(Effect.mapError(failed)),
          );
          if (!threadId) return yield* failed();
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
          if (!record.body.answer) yield* save("delivering");
          break;
        }
        case "dispatch-question": {
          if (!first.optionKey)
            return yield* new ChiefError({
              reason: "invalid-answer",
              detail: "Choose one of the options on this Dispatch question.",
            });
          const result = yield* Effect.result(
            answerAsDelegate(ref.id, first.optionKey).pipe(Effect.provideContext(dp)),
          );
          if (result._tag === "Failure") {
            yield* store.putRecord({ ...record, status: "returned" }).pipe(Effect.mapError(failed));
            return yield* new ChiefError({
              reason: "invalid-answer",
              detail: truncate(
                `Dispatch did not accept this answer. Check the original question. ${result.failure.detail}`,
                2000,
              ),
            });
          }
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
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError((error) => {
          if (error._tag === "TimeoutError") return failed();
          const refusal = Option.getOrUndefined(decodeRefusal(error.message));
          if (refusal) return refusal;
          return error.code === "orchestration_error"
            ? failed()
            : new ChiefError({ reason: "invalid-answer", detail: truncate(error.message, 2000) });
        }),
      );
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
    const deliveries = yield* store.listRecords({
      kind: "question-route",
      status: "delivering",
      limit: -1,
    });
    for (const { body } of deliveries) {
      if (body.ref && body.answer)
        yield* resolve({ ref: body.ref, answer: body.answer }, body.target).pipe(
          Effect.ignore({ log: true }),
        );
    }
    const pending = yield* store.listRecords({
      kind: "question-reply",
      status: "pending",
      limit: -1,
    });
    for (const row of pending) {
      const { ref, answer: original, checked } = row.body;
      let reason = row.body.refusal;
      if (!reason) {
        if (!checked && original.by !== "chief" && ref.kind !== "thread") {
          reason = "The card choices could not be verified. Check the original question.";
        } else {
          const result = yield* Effect.result(answer({ ref, answer: original }));
          if (result._tag === "Failure") {
            if (result.failure.reason === "delivery-failed") continue;
            reason = result.failure.detail;
          } else if (
            result.success.optionKey !== original.optionKey ||
            result.success.by !== original.by ||
            result.success.text !== original.text
          ) {
            reason = "The original already has a different answer.";
          }
        }
        if (reason) yield* store.putRecord({ ...row, body: { ...row.body, refusal: reason } });
      }
      if (reason) {
        const notice = chief.tell(
          `An answer was not delivered. ${reason}${hiddenIds([["chief-ref", keyOf(ref)]])}`,
          "reply-refused:" + row.id,
        );
        if (!(yield* Effect.isSuccess(notice))) continue;
      }
      yield* store.removeRecord("question-reply", row.id);
    }
  }).pipe(Effect.ignore({ log: true }));

  /** A saved question that is settled or back with the person must not reach Chief any more. */
  const dropSettled = Effect.fn("ChiefQuestions.dropSettled")(function* (
    offered: ReadonlySet<string> | null,
  ) {
    const waiting = yield* store.listRecords({
      kind: "question-source",
      status: "waiting",
      limit: -1,
    });
    for (const { id, body } of waiting) {
      const ref = body.question?.ref;
      if (ref?.environmentId !== here) continue;
      if (ref.kind === "dispatch-question" && offered === null) continue;
      const drop = Effect.gen(function* () {
        const route = Option.getOrNull(yield* store.getRecord("question-route", keyOf(ref)));
        const open =
          ref.kind === "dispatch-question"
            ? offered?.has(ref.id)
            : Option.getOrNull(yield* store.getRecord("call", ref.id))?.body.status ===
              "waits-for-you";
        if (open && route?.status === "sent") return;
        yield* store.removeRecord("question-source", id);
        // Chief never saw it, so an answer that is undone may offer it again.
        if (route?.status === "sent") yield* store.removeRecord("question-route", route.id);
      });
      yield* lock.withLock(keyOf(ref), drop);
    }
  });

  /** `questions` is null when Dispatch could not be read, which settles nothing. */
  const sync = Effect.fn("ChiefQuestions.sync")(function* (
    questions: readonly DpQuestion[] | null,
    waiting: readonly CoordinatorCall[],
  ) {
    const batch = yield* batchFor;
    const at = yield* Clock.currentTimeMillis;
    const hidden = new Set<string>();
    const offered = new Set<string>();
    const open = new Set(waiting.map((call) => call.id));
    for (const id of pendingCalls) if (!open.has(id)) pendingCalls.delete(id);
    for (const call of waiting) yield* routeCall(call, batch);
    const handOver = (question: Question) =>
      lock.withLock(keyOf(question.ref), offer(batch, question));
    for (const q of questions ?? []) {
      const expired = q.parkedAt !== null || (q.endsAt !== null && Date.parse(q.endsAt) <= at);
      if (q.for !== "person" || q.pending || expired || plainQuestion(q).later) continue;
      const protectedQuestion = q.protected !== null || q.guarded || q.decision !== null;
      const status = yield* handOver({
        ref: { environmentId: here, kind: "dispatch-question", id: q.id },
        from: "Dispatch",
        text: q.question,
        why: q.why ?? "",
        options: q.options.map(optionOf),
        irreversible: protectedQuestion,
      });
      if (status !== "sent") continue;
      offered.add(q.id);
      if (!protectedQuestion) hidden.add(q.id);
    }
    yield* dropSettled(questions && offered);
    return { hidden };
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
