import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import { awaitQuotedTurn } from "../pluginCards/core/quotedTurn.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import { ChiefService } from "../chief/services.ts";
import { answerLatest, type DpQuestion, listQuestions, showQuestion } from "./dpQuestions.ts";
import { answerText, makeAnswerMessages, optionLine } from "./passAnswerOn.ts";
import { plainQuestion } from "./plainQuestion.ts";
import { QuestionInbox } from "./QuestionInbox.ts";

const REFUSAL_SHOWN_MS = Duration.toMillis(Duration.minutes(10));
/** The quoted line is written after the message is sent, so only the transcript's end is read. */
const TAIL_BYTES = 4 * 1024 * 1024;
/** dp applies a typed yes after 60 seconds, and only when a dp command runs after that. */
const APPLIED_AFTER = Duration.seconds(61);
const APPLIED_RETRY = Duration.seconds(10);
const APPLIED_READS = 12;

const CANNOT_QUOTE = "Chief's chat can't take a typed yes. Press the button instead.";
const UNREADABLE = "Your yes could not be read from the chat. Press the button instead.";
const LATEST_CHANGED =
  "The latest question changed before your yes was read. Press the button instead.";
const LATEST_UNREADABLE =
  "The latest question could not be read, so your yes answered nothing. Press the button instead.";

const LATEST_IS_LATER =
  "Your yes answered nothing: dispatch would have given it to a step for later. Choose the answer on the question instead.";

const isBareYes = (text: string) => text.trim().toLowerCase().replace(/[.!]$/, "") === "yes";

/** A guest, an agent and the server can all send "yes"; only the person's own counts. */
const isTypedYes = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.context?.guest === undefined &&
  (message.context?.records.length ?? 0) === 0 &&
  message.attachments.length === 0 &&
  isBareYes(message.text);

/** A yes typed while the chat itself asks something answers that, not a recorded question. */
const asksItself = (shell: OrchestrationV2ThreadShell) =>
  (shell.openQuestionCount ?? 0) > 0 ||
  shell.possibleQuestionAt != null ||
  shell.pendingRuntimeRequest !== null;

const isWaiting = (question: DpQuestion) =>
  question.for === "person" &&
  question.parkedAt === null &&
  question.pending === null &&
  !question.later;

/**
 * The question `dp question answer --latest` would answer, or null when none waits. dp lists the
 * newest first, so an unreadable one above the first that waits could be the latest itself.
 */
const latestWaiting = ({
  value,
  skipped,
}: Extract<Effect.Success<typeof listQuestions>, { readonly kind: "ok" }>) => {
  const at = value.findIndex(isWaiting);
  if (skipped.some(({ after }) => at === -1 || after <= at)) return "unreadable";
  return value[at] ?? null;
};

/** Answers the latest recorded question when the person types only "yes" in Chief's chat. */
export const makeTypedYes = Effect.fnUntraced(function* (onChanged: Effect.Effect<void>) {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const index = yield* PluginThreadIndex;
  const coordinator = yield* CoordinatorService;
  const chief = yield* ChiefService;
  const inbox = Option.getOrUndefined(yield* Effect.serviceOption(QuestionInbox));
  const activeChief = chief.current.pipe(
    Effect.map((current) => (current?.on ? current.threadId : null)),
  );
  const { passOn } = yield* makeAnswerMessages;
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

  const handled = new Set<MessageId>();
  /** Lines that were taken for a yes, so that none is quoted for a second question. */
  const usedLines = new Set<string>();
  const answering = yield* Semaphore.make(1);
  let refusal: { readonly detail: string; readonly at: number } | null = null;

  const refuse = Effect.fn("TypedYes.refuse")(function* (detail: string) {
    refusal = { detail, at: yield* Clock.currentTimeMillis };
    yield* onChanged;
  });

  const logFailure = (threadId: ThreadId) => (cause: unknown) =>
    Effect.logWarning("a typed yes was not handled", { threadId, cause });

  /** The coordinator's text goes in front of these threads' messages, so none can be quoted. */
  const hasCoordinatorText = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (yield* coordinator.isCoordinatorThread(threadId)) return true;
    if (yield* coordinator.isOverseen(threadId)) return true;
    return yield* coordinator.remoteOversightOf(threadId).pipe(
      Effect.map((remote) => remote !== null),
      Effect.orElseSucceed(() => true),
    );
  });

  /**
   * Whether a link or secret card still asked when this message arrived. The shell cannot tell: the
   * message itself moves past a link card, and closes a secret card at its own `createdAt`.
   */
  const answersCard = Effect.fnUntraced(function* (message: OrchestrationV2ConversationMessage) {
    const { turnItems: cards } = yield* projections.getThreadRecords(
      message.threadId,
      ["turnItems"],
      { turnItemTypes: ["link_request", "secret_request"] },
    );
    const wasClosedSince = cards.some(
      (card) =>
        card.completedAt !== null &&
        DateTime.isLessThanOrEqualTo(card.startedAt ?? card.updatedAt, message.createdAt) &&
        DateTime.isGreaterThanOrEqualTo(card.completedAt, message.createdAt),
    );
    if (wasClosedSince) return true;
    const waitingLinks = cards.filter(
      (card) => card.type === "link_request" && card.status === "waiting",
    );
    if (waitingLinks.length === 0) return false;
    const { messages, runs } = yield* projections.getThreadRecords(
      message.threadId,
      ["messages", "runs"],
      { messageRoles: ["user"] },
    );
    const compactions = new Set(
      messages.flatMap((other) => (idleCompactionOf(other) === undefined ? [] : [other.id])),
    );
    const movedOnAt = [
      ...messages
        .filter(
          (other) =>
            other.createdBy === "user" &&
            other.scheduledTaskId === undefined &&
            !compactions.has(other.id) &&
            DateTime.isLessThan(other.createdAt, message.createdAt),
        )
        .map((other) => other.updatedAt),
      ...runs
        .filter((run) => run.status === "completed" && !compactions.has(run.userMessageId))
        .map((run) => run.requestedAt),
    ];
    return waitingLinks.some((card) => {
      const askedAt = card.startedAt ?? card.updatedAt;
      return !movedOnAt.some((at) => DateTime.isGreaterThan(at, askedAt));
    });
  });

  /** False once a queued message was edited or withdrawn: a line found for it is another's. */
  const isStillSent = Effect.fnUntraced(function* ({
    threadId,
    id,
    text,
  }: OrchestrationV2ConversationMessage) {
    const message = (yield* projections.getMessagesById(threadId, [id])).get(id);
    if (message?.text !== text) return false;
    if (message.runId === null) return true;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runIds: [message.runId],
    });
    return !runs.some(cancelledBeforeStart);
  });

  /** The asking thread hears of the yes only once it stands: until then it can be undone. */
  const passOnOnceApplied = Effect.fnUntraced(function* (
    questionId: string,
    uuid: string,
    typedIn: ThreadId,
  ) {
    yield* Effect.sleep(APPLIED_AFTER);
    for (let reads = 0; reads < APPLIED_READS; reads++) {
      if (reads > 0) yield* Effect.sleep(APPLIED_RETRY);
      const shown = yield* showQuestion(questionId).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("could not read whether a typed yes was applied", {
            questionId,
            code: error.code,
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
      if (shown === null || (shown.isOpen && shown.pending !== null)) continue;
      // Undone, or closed since by something else, which tells the thread itself.
      if (shown.isOpen || shown.outcome !== "answered" || shown.turn !== uuid) return;
      const label =
        shown.options.find((option) => option.key === shown.choice)?.label ?? shown.choice ?? "yes";
      return yield* passOn(shown, answerText(shown, optionLine(label)), typedIn);
    }
  });

  /** Whether dp took the yes. */
  const answerWith = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    asked: DpQuestion,
    transcriptPath: string,
    uuid: string,
  ) {
    // The line can be written a whole turn later, and dp answers whatever is the latest by then.
    const read = yield* listQuestions;
    if (read.kind === "failed") return yield* refuse(read.detail).pipe(Effect.as(false));
    if (read.kind !== "ok") return false;
    const latest = latestWaiting(read);
    if (latest === "unreadable") {
      return yield* refuse(LATEST_UNREADABLE).pipe(Effect.as(false));
    }
    // An answer on its way can be from an earlier yes to the same question.
    const isAnswered = read.value.some(({ id, pending }) => id === asked.id && pending !== null);
    if (latest === null || isAnswered) return yield* onChanged.pipe(Effect.as(false));
    if (latest.id !== asked.id || inbox?.withChief?.(latest.id))
      return yield* refuse(LATEST_CHANGED).pipe(Effect.as(false));
    if ((yield* activeChief) !== message.threadId) return yield* onChanged.pipe(Effect.as(false));
    return yield* answerLatest("yes", { transcriptPath, uuid }).pipe(
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            refusal = null;
            return onChanged.pipe(Effect.as(true));
          }),
        onFailure: (error) =>
          // dp's `not_found` also covers a missing decision, which the person should see.
          (error.code === "not_found" && error.detail.includes("nothing is waiting")
            ? onChanged
            : Effect.logWarning("dp refused a typed yes", {
                threadId: message.threadId,
                code: error.code,
              }).pipe(Effect.andThen(refuse(error.detail)))
          ).pipe(Effect.as(false)),
      }),
    );
  });

  const record = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    asked: DpQuestion,
    transcriptPath: string,
    fromOffset: number,
  ) {
    let isDone = false;
    let answeredBy: string | null = null;
    while (!isDone) {
      const uuid = yield* awaitQuotedTurn(
        transcriptPath,
        message.text.trim(),
        DateTime.formatIso(message.createdAt),
        fromOffset,
        "exact",
        usedLines,
      ).pipe(Effect.orElseSucceed(() => null));
      // One at a time, or two could both find the same question the latest and dp would give the
      // second answer to the next one.
      isDone = yield* answering.withPermits(1)(
        Effect.gen(function* () {
          if (uuid !== null && usedLines.has(uuid)) return false;
          if (!(yield* isStillSent(message))) return true;
          if (uuid === null) yield* refuse(UNREADABLE);
          else {
            usedLines.add(uuid);
            if (yield* answerWith(message, asked, transcriptPath, uuid)) answeredBy = uuid;
          }
          return true;
        }),
      );
    }
    if (answeredBy !== null) yield* passOnOnceApplied(asked.id, answeredBy, message.threadId);
  });

  const start = Effect.fn("TypedYes.start")(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    const scope = yield* Effect.scope;

    const receive = Effect.fnUntraced(
      function* (message: OrchestrationV2ConversationMessage) {
        if (!isTypedYes(message) || DateTime.toEpochMillis(message.createdAt) < startedAt) return;
        // Marked before Chief's state is read: a repeat must not be judged by a later state.
        if (handled.has(message.id)) return;
        handled.add(message.id);
        if (message.threadId !== (yield* activeChief)) return;
        const shell = yield* projections.getThreadShell(message.threadId);
        if (shell === null || asksItself(shell) || (yield* answersCard(message))) return;
        // Also keeps a missing or old dp, and an ordinary yes to Chief, from leaving a message.
        const read = yield* listQuestions;
        if (read.kind === "failed") {
          yield* Effect.logWarning("could not list questions for a typed yes", {
            threadId: message.threadId,
          });
        }
        if (read.kind !== "ok") return;
        const asked = latestWaiting(read);
        if (asked === "unreadable") return yield* refuse(LATEST_UNREADABLE);
        if (asked === null || inbox?.withChief?.(asked.id)) return;
        // An older dp does not mark these, and would give the yes to a step the person cannot see.
        if (plainQuestion(asked).later) return yield* refuse(LATEST_IS_LATER);
        if (yield* hasCoordinatorText(message.threadId)) return yield* refuse(CANNOT_QUOTE);
        const transcript = yield* index.claudeTranscript(message.threadId);
        if (transcript === null) return yield* refuse(UNREADABLE);
        const { transcriptPath } = transcript;
        const size = yield* fs.stat(transcriptPath).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        // The line can take a whole turn to appear, which must not hold up later messages.
        yield* record(message, asked, transcriptPath, Math.max(0, size - TAIL_BYTES)).pipe(
          Effect.catchCause(logFailure(message.threadId)),
          Effect.provideContext(services),
          Effect.forkIn(scope),
        );
      },
      (effect, message) => effect.pipe(Effect.catchCause(logFailure(message.threadId))),
    );

    yield* forkParked(
      eventSink.stream({ afterSequence, eventType: "message.updated" }).pipe(
        Stream.runForEach(({ event }) =>
          event.type === "message.updated"
            ? receive(event.payload).pipe(Effect.provideContext(services))
            : Effect.void,
        ),
        Effect.catch((cause) =>
          Effect.logWarning("The stream of typed yes messages failed", { cause }),
        ),
      ),
    );
  });

  const lastRefusal = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return refusal === null || now - refusal.at >= REFUSAL_SHOWN_MS
      ? null
      : { detail: refusal.detail, at: DateTime.formatIso(DateTime.makeUnsafe(refusal.at)) };
  });

  return { start, lastRefusal };
});
