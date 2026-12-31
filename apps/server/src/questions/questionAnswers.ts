import type { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  type CallDecision,
  type CoordinatorError,
} from "@t3tools/contracts/coordinator";
import { QuestionInboxError } from "@t3tools/contracts/questionInbox";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import { ExternalSessionHolds } from "../orchestration-v2/ExternalSessionHolds.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import { awaitQuotedTurn } from "../pluginCards/core/quotedTurn.ts";
import { findQuotedTurn } from "../pluginCards/dispatch/decisionAnswer.ts";
import { locateDp } from "../pluginCards/runs/dpCommand.ts";
import * as ProcessRunner from "../processRunner.ts";
import { AccountAsks } from "../accounts/ask/AccountAsks.ts";
import { ChiefCards, ChiefService } from "../chief/services.ts";
import { answerCard, isChiefCard } from "./chiefQuestions.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { PluginCards } from "../pluginCards/core/PluginCards.ts";
import { DECISION_PREFIX, decisionItemId, listOrphanDecisions } from "./orphanDecisions.ts";
import {
  answerByButton,
  answerDecisionByButton,
  answerQuestion,
  type DpQuestion,
  listQuestions,
  markNotNeeded,
  type QuestionCommandError,
  type QuotedTurnRef,
  showQuestion,
  undoAnswer,
} from "./dpQuestions.ts";
import {
  answerText,
  askingThreads,
  makeAnswerMessages,
  optionLine,
  questionLine,
} from "./passAnswerOn.ts";

export interface QuestionAnswerProgress {
  readonly status: "recording" | "failed";
  /** The chosen option's label; null for "not needed". */
  readonly label: string | null;
  /** Why it failed, in dp's words when dp refused. */
  readonly detail: string | null;
  readonly reason: QuestionInboxError["reason"] | null;
}

export class QuestionAnswers extends Context.Service<
  QuestionAnswers,
  {
    /**
     * The person's own button press, and nothing else may call it: a question with a decision is
     * answered in the person's name with no message to prove it. Returns once recording starts, and
     * `progress` shows how that goes.
     */
    readonly answer: (
      id: string,
      optionKey: string,
      note?: string,
    ) => Effect.Effect<void, QuestionInboxError>;
    /** Returns once the message is posted; `progress` shows the recording that follows. */
    readonly notNeeded: (id: string) => Effect.Effect<void, QuestionInboxError>;
    readonly undo: (id: string) => Effect.Effect<void, QuestionInboxError>;
    readonly progress: Effect.Effect<ReadonlyMap<string, QuestionAnswerProgress>>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/questions/questionAnswers") {}

const CALL_ID_PREFIX = "call:";
export const ACCOUNT_ID_PREFIX = "account:";
/** Enough to find an answer posted before a restart without reading a long chat's whole transcript. */
const EARLIER_POST_BYTES = 4 * 1024 * 1024;

/** The codes that say the question is gone, so there is nothing left to record. */
const GONE_CODES: ReadonlySet<string | null> = new Set([
  "question_closed",
  "decision_closed",
  "question_not_found",
]);

const decodeCallId = Schema.decodeUnknownOption(CoordinatorCallId);

type Recorded = Effect.Effect<
  unknown,
  QuestionCommandError,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
>;

interface Choice {
  readonly label: string | null;
  readonly line: string;
  /** What dp calls a question that closed with this choice. */
  readonly closesAs: { readonly outcome: string; readonly choice: string | null };
  readonly record:
    | { readonly by: "message"; readonly run: (turn: QuotedTurnRef) => Recorded }
    /** Nothing is posted before dp accepts it, or a refused one would read as an approval. */
    | { readonly by: "button"; readonly run: Recorded };
}

interface PostedAnswer extends QuotedTurnRef {
  readonly text: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

interface AnswerPost {
  readonly text: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly turn: Effect.Effect<PostedAnswer, QuestionInboxError, FileSystem.FileSystem>;
  /** False once the message can no longer reach the transcript, as when it was taken off the queue. */
  readonly isUsable: Effect.Effect<boolean>;
}

const commandFailure = (error: QuestionCommandError) =>
  new QuestionInboxError({
    reason:
      error.code === null
        ? "failed"
        : error.code === "unknown_command" || error.code === "unknown_verb"
          ? "dp-too-old"
          : "refused",
    detail: error.detail,
  });

const undoFailure = (error: QuestionCommandError) => {
  switch (error.code) {
    case "question_undo_too_late":
      return new QuestionInboxError({ reason: "too-late", detail: error.detail });
    case "question_closed":
      return new QuestionInboxError({ reason: "closed", detail: error.detail });
    case "question_not_found":
      return new QuestionInboxError({ reason: "not-found", detail: error.detail });
    default:
      return commandFailure(error);
  }
};

const callFailure = (decision: CallDecision) => (error: CoordinatorError) => {
  const reason =
    error.reason === "not_found"
      ? "not-found"
      : error.reason !== "call_transition_refused"
        ? "failed"
        : decision.action === "undo"
          ? "too-late"
          : "refused";
  return new QuestionInboxError({ reason, detail: error.detail });
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const index = yield* PluginThreadIndex;
  const pluginCards = Option.getOrUndefined(yield* Effect.serviceOption(PluginCards));
  const holds = yield* ExternalSessionHolds;
  const coordinator = yield* CoordinatorService;
  const calls = yield* CoordinatorCalls;
  const chief = yield* ChiefService;
  const cards = Option.getOrUndefined(yield* Effect.serviceOption(ChiefCards));
  const accountAsks = Option.getOrUndefined(yield* Effect.serviceOption(AccountAsks));
  const activeChief = chief.current.pipe(
    Effect.map((current) => (current?.on ? current.threadId : null)),
    Effect.tapError((error) =>
      Effect.logWarning("Could not read Chief's chat", { reason: error.reason }),
    ),
    Effect.mapError(
      () => new QuestionInboxError({ reason: "failed", detail: "Cannot read Chief's chat." }),
    ),
  );
  const scope = yield* Scope.Scope;
  const services = (yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >()).pipe(
    Context.pick(
      FileSystem.FileSystem,
      Path.Path,
      ProcessRunner.ProcessRunner,
      HostProcess.Environment,
      HostProcess.HomeDirectory,
      HostProcess.Platform,
    ),
  );
  const fs = Context.get(services, FileSystem.FileSystem);
  const initiativesRoot = yield* dispatchInitiativesRoot.pipe(Effect.provideContext(services));

  const changes = yield* PubSub.unbounded<void>();
  let progress: ReadonlyMap<string, QuestionAnswerProgress> = new Map();
  const running = new Map<string, Deferred.Deferred<void, QuestionInboxError>>();
  // Kept after a failure: a retry quotes the same message, or corrects it if the question has closed.
  const lastPosts = new Map<
    string,
    AnswerPost & { readonly question: DpQuestion; readonly choice: Choice }
  >();
  const { shellOf, send, passOn } = yield* makeAnswerMessages;

  const setProgress = (id: string, next: QuestionAnswerProgress | null) =>
    Effect.suspend(() => {
      const updated = new Map(progress);
      if (next === null) updated.delete(id);
      else updated.set(id, next);
      progress = updated;
      return PubSub.publish(changes, undefined);
    });

  /** Runs one attempt per question; a call made meanwhile gets the running one's result. */
  const once = (
    id: string,
    attempt: (
      posted: Deferred.Deferred<void, QuestionInboxError>,
    ) => Effect.Effect<void, QuestionInboxError>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const current = running.get(id);
        if (current !== undefined) return yield* restore(Deferred.await(current));
        const posted = Deferred.makeUnsafe<void, QuestionInboxError>();
        running.set(id, posted);
        // The send can commit before the caller hears of it, so the attempt outlives its caller.
        yield* attempt(posted).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (running.get(id) === posted) running.delete(id);
              return Deferred.done(posted, exit);
            }),
          ),
          Effect.forkIn(scope),
        );
        return yield* restore(Deferred.await(posted));
      }),
    );

  /** The coordinator's text goes in front of these threads' messages, so none can be quoted. */
  const hasCoordinatorText = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (yield* coordinator.isCoordinatorThread(threadId)) return true;
    if (yield* coordinator.isOverseen(threadId)) return true;
    return yield* coordinator.remoteOversightOf(threadId).pipe(
      Effect.map((remote) => remote !== null),
      Effect.orElseSucceed(() => true),
    );
  });

  const quotablePlace = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (holds.heldBy(threadId) !== null) return null;
    const shell = yield* shellOf(threadId);
    if (shell === null || (yield* hasCoordinatorText(threadId))) return null;
    const transcript = yield* index.claudeTranscript(threadId);
    return transcript === null
      ? null
      : { threadId, projectId: shell.projectId, transcriptPath: transcript.transcriptPath };
  });

  const choosePlace = Effect.fnUntraced(function* (question: DpQuestion) {
    for (const threadId of askingThreads(question)) {
      const place = yield* quotablePlace(threadId);
      if (place !== null) return place;
    }
    const chiefThreadId = yield* activeChief;
    const place = chiefThreadId === null ? null : yield* quotablePlace(chiefThreadId);
    if (place === null) return yield* new QuestionInboxError({ reason: "nowhere-to-answer" });
    return place;
  });

  const isUnderWay = Effect.fn("QuestionAnswers.isUnderWay")(
    function* (threadId: ThreadId, messageId: MessageId) {
      const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
      const runId = message?.runId ?? null;
      if (runId === null) return false;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      return runs.some((run) => !ThreadManagementService.isTerminalRunStatus(run.status));
    },
    Effect.tapError(() =>
      Effect.logWarning("could not read whether a posted answer is still queued"),
    ),
    Effect.orElseSucceed(() => true),
  );

  /** Posts the answer, unless the chat already ends on it and no other answer is on its way there. */
  const post = Effect.fnUntraced(function* (
    question: DpQuestion,
    text: string,
    otherAnswerPosted: boolean,
  ) {
    const { threadId, projectId, transcriptPath } = yield* choosePlace(question);
    const posted = (uuid: string): PostedAnswer => ({
      text,
      threadId,
      projectId,
      transcriptPath,
      uuid,
    });
    const size = yield* fs.stat(transcriptPath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
    const earlier = yield* findQuotedTurn(
      transcriptPath,
      text,
      question.raisedAt,
      Math.max(0, size - EARLIER_POST_BYTES),
      "contains",
      (body) => body.split("\n").includes(questionLine(question.id)),
    );
    if (earlier.uuid !== null && !otherAnswerPosted) {
      return {
        text,
        threadId,
        projectId,
        turn: Effect.succeed(posted(earlier.uuid)),
        isUsable: Effect.succeed(true),
      } satisfies AnswerPost;
    }
    if (!askingThreads(question).includes(threadId) && (yield* activeChief) !== threadId)
      return yield* new QuestionInboxError({ reason: "nowhere-to-answer" });
    const messageId = yield* send(question.id, { threadId, projectId }, text).pipe(
      Effect.mapError(
        (error) => new QuestionInboxError({ reason: "failed", detail: error.message }),
      ),
    );
    return {
      text,
      threadId,
      projectId,
      turn: awaitQuotedTurn(
        transcriptPath,
        text,
        question.raisedAt,
        earlier.nextOffset,
        "contains",
      ).pipe(
        Effect.map(posted),
        Effect.mapError(
          (error) => new QuestionInboxError({ reason: "not-recorded", detail: error.detail }),
        ),
      ),
      isUsable: isUnderWay(threadId, messageId),
    } satisfies AnswerPost;
  });

  /**
   * Whether the question closed with this very choice. If not, says so where the answer was posted:
   * left alone, the message would look like the person's answer.
   */
  const standsAsPosted = Effect.fnUntraced(function* (
    question: DpQuestion,
    choice: Choice,
    answer: Pick<PostedAnswer, "threadId" | "projectId">,
  ) {
    const closed = yield* showQuestion(question.id).pipe(Effect.orElseSucceed(() => null));
    if (
      closed?.outcome === choice.closesAs.outcome &&
      closed.choice === choice.closesAs.choice &&
      !closed.isOpen
    ) {
      return true;
    }
    const chosen = closed?.outcome === "answered" ? closed.choice : null;
    const chosenLabel =
      closed?.options.find((option) => option.key === chosen)?.label ?? chosen ?? null;
    const line = [
      `Correction: "${choice.label ?? choice.line}" was not recorded.`,
      chosenLabel === null
        ? "The question was already closed."
        : `The question was already answered: ${chosenLabel}`,
    ].join(" ");
    yield* send(question.id, answer, answerText(question, line), {
      createdBy: "system",
      creationSource: "server",
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not correct an answer that was not recorded", {
          questionId: question.id,
          threadId: answer.threadId,
          error: error._tag,
        }),
      ),
    );
    return false;
  });

  /** False when dp says the question is gone. */
  const accepted = (recorded: Recorded) =>
    recorded.pipe(
      Effect.as(true),
      Effect.catch((error) =>
        GONE_CODES.has(error.code) ? Effect.succeed(false) : Effect.fail(commandFailure(error)),
      ),
    );

  /** Posts the answer when dp needs a message to quote, and returns how to record it. */
  const prepare = Effect.fnUntraced(function* (question: DpQuestion, choice: Choice) {
    const { id } = question;
    const { record } = choice;
    const text = answerText(question, choice.line);
    if (record.by === "button") {
      return Effect.gen(function* () {
        if (yield* accepted(record.run)) yield* passOn(question, text, null);
      });
    }
    const last = lastPosts.get(id);
    const isSameAnswer = last?.text === text;
    const current: AnswerPost =
      last !== undefined && isSameAnswer && (yield* last.isUsable)
        ? last
        : yield* post(question, text, last !== undefined && !isSameAnswer);
    const kept = { ...current, question, choice };
    lastPosts.set(id, kept);
    return Effect.gen(function* () {
      const answer = yield* current.turn;
      lastPosts.set(id, {
        ...kept,
        turn: Effect.succeed(answer),
        isUsable: Effect.succeed(true),
      });
      const isRecorded = yield* accepted(record.run(answer));
      lastPosts.delete(id);
      if (isRecorded || (yield* standsAsPosted(question, choice, answer))) {
        yield* passOn(question, text, answer.threadId);
      }
    });
  });

  const openQuestion = Effect.fnUntraced(function* (id: string) {
    const read = yield* listQuestions;
    switch (read.kind) {
      case "missing":
        return yield* new QuestionInboxError({ reason: "dp-missing" });
      case "incompatible":
        return yield* new QuestionInboxError({ reason: "dp-too-old", detail: read.detail });
      case "failed":
        return yield* new QuestionInboxError({ reason: "failed", detail: read.detail });
    }
    const question = read.value.find((candidate) => candidate.id === id);
    if (question === undefined) {
      const last = lastPosts.get(id);
      lastPosts.delete(id);
      yield* setProgress(id, null);
      if (last !== undefined) yield* standsAsPosted(last.question, last.choice, last);
      return yield* new QuestionInboxError({ reason: "closed" });
    }
    if (question.for !== "person") return yield* new QuestionInboxError({ reason: "not-found" });
    return question;
  });

  const respond = (
    id: string,
    choose: (question: DpQuestion) => Effect.Effect<Choice, QuestionInboxError>,
  ) =>
    once(
      id,
      Effect.fnUntraced(function* (posted) {
        const question = yield* openQuestion(id);
        const choice = yield* choose(question);
        const recording = yield* prepare(question, choice);
        const { label } = choice;
        yield* setProgress(id, { status: "recording", label, detail: null, reason: null });
        yield* Deferred.succeed(posted, undefined);

        const failure = yield* recording.pipe(
          Effect.as(null),
          Effect.catchDefect((defect) =>
            Effect.logError("recording an answer stopped unexpectedly", {
              questionId: id,
              defect,
            }).pipe(Effect.andThen(Effect.fail(new QuestionInboxError({ reason: "failed" })))),
          ),
          Effect.catch((error) =>
            Effect.logWarning("an answer was not recorded", {
              questionId: id,
              reason: error.reason,
            }).pipe(Effect.as(error)),
          ),
        );
        // Whoever sees the outcome may retry at once and must not be handed this attempt.
        running.delete(id);
        yield* setProgress(
          id,
          failure === null
            ? null
            : {
                status: "failed",
                label,
                detail: failure.detail ?? null,
                reason: failure.reason,
              },
        );
      }, Effect.provideContext(services)),
    );

  const decideCall = Effect.fnUntraced(function* (id: string, decision: CallDecision) {
    const callId = decodeCallId(id.slice(CALL_ID_PREFIX.length));
    if (Option.isNone(callId)) return yield* new QuestionInboxError({ reason: "not-found" });
    yield* calls
      .decide({ kind: "person" }, callId.value, decision)
      .pipe(Effect.mapError(callFailure(decision)));
  });

  /** The folder comes from the registry, never from the id the client sent. */
  const answerOrphan = Effect.fnUntraced(function* (id: string, optionKey: string) {
    const known = yield* index.checkouts;
    const unowned = pluginCards === undefined ? [] : yield* pluginCards.unownedDecisions;
    const orphans = yield* listOrphanDecisions(initiativesRoot, known, unowned);
    const found = orphans.find(({ record }) => decisionItemId(record) === id);
    if (found === undefined) return yield* new QuestionInboxError({ reason: "closed" });
    const option = found.record.options.find((candidate) => candidate.key === optionKey);
    if (option === undefined) return yield* new QuestionInboxError({ reason: "not-found" });
    yield* setProgress(id, {
      status: "recording",
      label: option.label,
      detail: null,
      reason: null,
    });
    yield* answerDecisionByButton(found.record, optionKey).pipe(
      Effect.mapError((error) =>
        GONE_CODES.has(error.code)
          ? new QuestionInboxError({ reason: "closed" })
          : commandFailure(error),
      ),
      Effect.ensuring(setProgress(id, null)),
    );
  });

  const answerAccountAsk = Effect.fnUntraced(function* (
    id: string,
    optionKey: string,
    note: string | undefined,
  ) {
    if (optionKey !== "allow" && optionKey !== "no") {
      return yield* new QuestionInboxError({ reason: "not-found" });
    }
    const ask = id.slice(ACCOUNT_ID_PREFIX.length);
    const taken =
      accountAsks !== undefined &&
      (yield* accountAsks.answer(ask, optionKey === "allow", note ?? null));
    if (!taken) return yield* new QuestionInboxError({ reason: "closed" });
  });

  const answer = Effect.fn("QuestionAnswers.answer")(function* (
    id: string,
    optionKey: string,
    note?: string,
  ) {
    if (isChiefCard(id)) return yield* answerCard(cards, id, optionKey);
    // `once` keeps the start running when the client that allowed it disconnects.
    if (id.startsWith(ACCOUNT_ID_PREFIX)) {
      return yield* once(id, () => answerAccountAsk(id, optionKey, note));
    }
    if (id.startsWith(DECISION_PREFIX)) {
      return yield* once(id, () =>
        answerOrphan(id, optionKey).pipe(Effect.provideContext(services)),
      );
    }
    if (id.startsWith(CALL_ID_PREFIX)) {
      return yield* once(id, () => decideCall(id, { action: "approve", option: optionKey }));
    }
    return yield* respond(id, (question) => {
      const option = question.options.find((candidate) => candidate.key === optionKey);
      if (option === undefined) return Effect.fail(new QuestionInboxError({ reason: "not-found" }));
      return Effect.succeed({
        label: option.label,
        line: optionLine(option.label),
        closesAs: { outcome: "answered", choice: optionKey },
        record:
          question.decision !== null || question.guarded
            ? { by: "button", run: answerByButton(question, optionKey) }
            : { by: "message", run: (turn) => answerQuestion(question, optionKey, turn) },
      });
    });
  });

  const notNeeded = Effect.fn("QuestionAnswers.notNeeded")(function* (id: string) {
    if (id.startsWith(CALL_ID_PREFIX)) {
      return yield* once(id, () => decideCall(id, { action: "not-now" }));
    }
    return yield* respond(id, () =>
      Effect.succeed({
        label: null,
        line: "Not needed",
        closesAs: { outcome: "not-needed", choice: null },
        record: { by: "message", run: (turn) => markNotNeeded(id, turn) },
      }),
    );
  });

  const undo = Effect.fn("QuestionAnswers.undo")(function* (id: string) {
    if (id.startsWith(CALL_ID_PREFIX)) return yield* decideCall(id, { action: "undo" });
    if ((yield* locateDp) === null) return yield* new QuestionInboxError({ reason: "dp-missing" });
    yield* undoAnswer(id).pipe(Effect.mapError(undoFailure));
  }, Effect.provideContext(services));

  return QuestionAnswers.of({
    answer,
    notNeeded,
    undo,
    progress: Effect.sync(() => progress),
    changes: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(QuestionAnswers, make);
