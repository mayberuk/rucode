// oxlint-disable effecttsgo/node-builtin-import -- loaded by plain Node scripts outside the Effect runtime, so it hashes with node:crypto.
import * as NodeCrypto from "node:crypto";

import { type MessageId, type RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorCallId } from "@t3tools/contracts/coordinator";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2OpenQuestion,
  type OrchestrationV2TurnItem,
  QUESTION_TEXT_MAX_CHARS,
} from "@t3tools/contracts/orchestrationV2";
import { writtenQuestions } from "@t3tools/shared/closingQuestions";
import { truncate } from "@t3tools/shared/String";
import type * as DateTime from "effect/DateTime";

export interface DetectedQuestion {
  readonly key: string;
  readonly text: string;
  readonly summary: string;
  readonly kind: "just-confirm" | "needs-your-call";
}

export interface DetectedAsks {
  readonly questions: ReadonlyArray<DetectedQuestion>;
  readonly possibleQuestion: boolean;
}

export interface QuestionState {
  readonly openQuestions: ReadonlyArray<OrchestrationV2OpenQuestion>;
  readonly dismissedQuestionKeys: ReadonlyArray<string>;
  readonly possibleQuestionAt: DateTime.Utc | null;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SUMMARY_LENGTH = 60;
const CLOSED_QUESTIONS_MAX = 20;
export const CALL_KEY = "call-";
/** Message ids of the server's notes about a question. A reply that asks nothing leaves it as is. */
export const TAKEN_OVER_NOTE = "question-taken-over:";
export const STILL_NEEDED_NOTE = "question-still-needed:";
export const OLD_DECISION_NOTE = "decision-still-needed:";
export const ACCOUNT_ASK_NOTE = "account-ask-note:";
export const QUESTION_NOTES = [
  TAKEN_OVER_NOTE,
  STILL_NEEDED_NOTE,
  OLD_DECISION_NOTE,
  ACCOUNT_ASK_NOTE,
];
/** Ends every note: a reply that asks only something new drops the questions asked before it. */
export const REPEAT_OPEN_QUESTIONS =
  "If your reply asks anything, repeat every question you still wait on.";
export const isQuestionNote = (id: string) =>
  QUESTION_NOTES.some((prefix) => id.startsWith(prefix));
const REQUEST_PREFIX = "question:";
/** Every open thread's shell goes to every client, so it carries no whole paragraphs. */
export const SHELL_QUESTION_MAX_CHARS = 200;

function summarizeQuestion(text: string): string {
  if (text.length <= SUMMARY_LENGTH) return text;

  const prefix = text.slice(0, SUMMARY_LENGTH);
  const boundary = /\s/.test(text.charAt(SUMMARY_LENGTH))
    ? SUMMARY_LENGTH
    : prefix.search(/\s+\S*$/);
  return `${(boundary > 0 ? prefix.slice(0, boundary) : prefix).trimEnd()}…`;
}

function recordedQuestions(finalMessage: string): ReadonlyArray<DetectedQuestion> {
  const questions = new Map<string, DetectedQuestion>();
  for (const asked of writtenQuestions(finalMessage)) {
    const text = asked.text.replaceAll("**", "").trim();
    const key = NodeCrypto.createHash("sha256")
      .update(text.replace(/\s+/g, " "))
      .digest("hex")
      .slice(0, 16);
    if (questions.has(key)) continue;
    questions.set(key, {
      key,
      text,
      summary: summarizeQuestion(text),
      kind: asked.label === "Just confirm" ? "just-confirm" : "needs-your-call",
    });
  }
  return [...questions.values()];
}

function endsInQuestion(finalMessage: string): boolean {
  let fence: string | undefined;
  let lastProseLine = "";
  let startsParagraph = true;
  for (const line of finalMessage.split(/\r?\n/)) {
    const fenceMatch = FENCE_LINE.exec(line);
    const marker = fenceMatch?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && fenceMatch?.[2]?.trim() === "") fence = undefined;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      startsParagraph = true;
      continue;
    }
    if (/^ {0,3}>/.test(line) || line.trim() === "") {
      startsParagraph = true;
      continue;
    }
    if (startsParagraph && /^(?: {4}| {0,3}\t)/.test(line)) continue;

    lastProseLine = line;
    startsParagraph = false;
  }
  return lastProseLine.replace(/[*_\s]+$/, "").endsWith("?");
}

export function detectAsks(finalMessage: string): DetectedAsks {
  const questions = recordedQuestions(finalMessage);
  return {
    questions,
    possibleQuestion: questions.length === 0 && endsInQuestion(finalMessage),
  };
}

/** What a completed run asks in its answer, and whether it ended without one. */
export function detectRunAsks(turnItems: ReadonlyArray<OrchestrationV2TurnItem>) {
  const messages = turnItems.filter((item) => item.type === "assistant_message");
  const answer =
    messages.findLast((item) => item.phase === "final_answer") ??
    messages.findLast((item) => item.delivery !== "async");
  return {
    ...detectAsks(answer?.text ?? ""),
    noReply: !answer?.text.trim(),
    ...(answer === undefined ? {} : { messageId: answer.messageId }),
  };
}

const isCallKey = (key: string) => key.startsWith(CALL_KEY);

const oldestFirst = (questions: ReadonlyArray<OrchestrationV2OpenQuestion>) =>
  questions.toSorted((a, b) => a.firstAskedAt.epochMilliseconds - b.firstAskedAt.epochMilliseconds);

/** `answered` says the run took up the person's message, so what it no longer asks is settled. */
export function recordAsks(
  previous: QuestionState,
  asks: DetectedAsks,
  run: {
    readonly runId: RunId;
    readonly completedAt: DateTime.Utc;
    readonly answered: boolean;
    readonly messageId?: MessageId | undefined;
  },
): QuestionState {
  const { runId, completedAt, answered, messageId } = run;
  const dismissedKeys = new Set(previous.dismissedQuestionKeys);
  const askedKeys = new Set(asks.questions.map((question) => question.key));
  const firstAskedAtByKey = new Map(
    previous.openQuestions.map((question) => [question.key, question.firstAskedAt]),
  );
  const asked = asks.questions
    .filter((question) => !dismissedKeys.has(question.key))
    .map((question) => ({
      ...question,
      text: question.text.slice(0, QUESTION_TEXT_MAX_CHARS),
      firstAskedAt: firstAskedAtByKey.get(question.key) ?? completedAt,
      runId,
      ...(messageId === undefined ? {} : { messageId }),
    }));
  const kept = previous.openQuestions.filter(
    ({ key }) => !askedKeys.has(key) && (!answered || isCallKey(key)),
  );

  return {
    openQuestions: oldestFirst([...kept, ...asked]),
    dismissedQuestionKeys: previous.dismissedQuestionKeys.filter(
      (key) => !answered || askedKeys.has(key) || isCallKey(key),
    ),
    // Only a guess, so any later reply that does not end in a question withdraws it.
    possibleQuestionAt: asks.possibleQuestion ? (previous.possibleQuestionAt ?? completedAt) : null,
  };
}

/** Takes the questions over into a run that ended without a reply, or they would count as answered by it. */
export function carryQuestions(previous: QuestionState, runId: RunId): QuestionState {
  return {
    ...previous,
    openQuestions: previous.openQuestions.map((question) =>
      isCallKey(question.key) || question.runId === undefined
        ? question
        : { ...question, runId, writtenInRunId: question.writtenInRunId ?? question.runId },
    ),
  };
}

export function callQuestion(call: {
  readonly id: CoordinatorCallId;
  readonly question: string;
  readonly createdAt: DateTime.Utc;
}): OrchestrationV2OpenQuestion {
  const digest = NodeCrypto.createHash("sha256").update(call.id).digest("hex");
  return {
    key: `${CALL_KEY}${digest}`.slice(0, 16),
    text: call.question.slice(0, QUESTION_TEXT_MAX_CHARS),
    summary: summarizeQuestion(call.question),
    kind: "needs-your-call",
    firstAskedAt: call.createdAt,
  };
}

/**
 * Swaps the call cards for the ones waiting now; a card dismissed in the thread stays quiet.
 * A question settled elsewhere is not dismissed, since a later run can ask it again.
 */
export function syncCalls(
  previous: QuestionState,
  waiting: ReadonlyArray<OrchestrationV2OpenQuestion>,
  settledQuestions: ReadonlyArray<{ readonly key: string; readonly runId: RunId }> = [],
): QuestionState {
  const waitingKeys = new Set(waiting.map(({ key }) => key));
  const dismissedKeys = new Set(previous.dismissedQuestionKeys);
  return {
    ...previous,
    openQuestions: oldestFirst([
      ...previous.openQuestions.filter(
        ({ key, runId }) =>
          !isCallKey(key) &&
          !settledQuestions.some((settled) => settled.key === key && settled.runId === runId),
      ),
      ...waiting.filter(({ key }) => !dismissedKeys.has(key)),
    ]),
    dismissedQuestionKeys: previous.dismissedQuestionKeys.filter(
      (key) => !isCallKey(key) || waitingKeys.has(key),
    ),
  };
}

/**
 * What a coordinator's answer settles: the questions of the run that asked last. An older question
 * can be the person's, whom the coordinator does not speak for on a thread they started.
 */
export function lastAskedQuestions(thread: Pick<OrchestrationV2AppThread, "openQuestions">) {
  const asked = (thread.openQuestions ?? []).flatMap(({ key, runId, writtenInRunId }) =>
    runId === undefined ? [] : [{ key, runId, writtenIn: writtenInRunId ?? runId }],
  );
  const last = asked.at(-1)?.writtenIn;
  return asked
    .filter(({ writtenIn }) => writtenIn === last)
    .map(({ key, runId }) => ({ key, runId }));
}

const questionRequestId = ({ key, firstAskedAt }: OrchestrationV2OpenQuestion) =>
  RuntimeRequestId.make(`${REQUEST_PREFIX}${key}:${firstAskedAt.epochMilliseconds}`);

/** The newest finished reply in a thread, which decides whether an earlier question still asks. */
export interface LastReply {
  readonly runId: RunId;
  readonly requestedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
}

export interface QuestionStanding {
  /** Null when the thread has no finished reply on record. */
  readonly lastReply: LastReply | null;
  /** The run taking up the person's latest message. */
  readonly answeringRunId: RunId | null;
  /** When the person last wrote, unless they withdrew that message before an agent read it. */
  readonly personWroteAt: DateTime.Utc | null;
}

const isAfter = (at: DateTime.Utc | null, since: DateTime.Utc) =>
  at !== null && at.epochMilliseconds > since.epochMilliseconds;

/** Whether the newest reply asked it. One it left out stays recorded, but no longer marks the chat. */
const isInLastReply = (
  { runId, writtenInRunId, firstAskedAt }: OrchestrationV2OpenQuestion,
  lastReply: LastReply | null,
) =>
  lastReply === null ||
  (runId === undefined
    ? firstAskedAt.epochMilliseconds >= lastReply.requestedAt.epochMilliseconds
    : (writtenInRunId ?? runId) === lastReply.runId);

function isAnswered(
  { runId, writtenInRunId, firstAskedAt }: OrchestrationV2OpenQuestion,
  { lastReply, answeringRunId, personWroteAt }: QuestionStanding,
) {
  if (runId === undefined) return isAfter(personWroteAt, firstAskedAt);
  if (answeringRunId !== null && answeringRunId !== (writtenInRunId ?? runId)) return true;
  return lastReply !== null && isAfter(personWroteAt, lastReply.completedAt);
}

/** The question key a pending-request id stands for, or null for a provider's own request. */
export const questionKeyOfRequest = (requestId: string) =>
  requestId.startsWith(REQUEST_PREFIX)
    ? (requestId.slice(REQUEST_PREFIX.length).split(":", 1)[0] ?? null)
    : null;

/** Clients announce a request whose id changed, so only a newly opened question changes it. */
export function nextQuestionAlertId(
  previous: Pick<OrchestrationV2AppThread, "openQuestions" | "questionAlertId">,
  openQuestions: ReadonlyArray<OrchestrationV2OpenQuestion>,
) {
  const known = new Set(previous.openQuestions?.map(({ key }) => key));
  const opened = openQuestions.findLast(({ key }) => !known.has(key));
  if (opened !== undefined) return questionRequestId(opened);
  return openQuestions.length === 0 ? null : (previous.questionAlertId ?? null);
}

/** The questions that wait on the person now, as one request; null while the thread is settled. */
export function pendingQuestionRequest(
  thread: Pick<OrchestrationV2AppThread, "openQuestions" | "questionAlertId" | "settledOverride">,
  standing: QuestionStanding,
) {
  if (thread.settledOverride === "settled") return null;
  const waiting = (thread.openQuestions ?? []).filter(
    (question) => isInLastReply(question, standing.lastReply) && !isAnswered(question, standing),
  );
  const newest = waiting.at(-1);
  if (newest === undefined) return null;
  return {
    id: thread.questionAlertId ?? questionRequestId(newest),
    kind: "user_input" as const,
    createdAt: newest.firstAskedAt,
    blocking: false,
    ...(waiting.every(({ key }) => isCallKey(key)) ? { callCardsOnly: true } : {}),
  };
}

export function dismissQuestion(
  previous: QuestionState,
  key: string,
  { mayAskAgain = false } = {},
): QuestionState | null {
  const openQuestions = previous.openQuestions.filter((question) => question.key !== key);
  if (openQuestions.length === previous.openQuestions.length) return null;

  return {
    ...previous,
    openQuestions,
    dismissedQuestionKeys: mayAskAgain
      ? previous.dismissedQuestionKeys
      : [...previous.dismissedQuestionKeys, key],
  };
}

/** What a client may take as proof that a question ended: it was open, and now it is not. */
export function closedQuestions(
  previous: Pick<OrchestrationV2AppThread, "openQuestions" | "closedQuestions">,
  openQuestions: ReadonlyArray<OrchestrationV2OpenQuestion>,
) {
  const open = new Set(openQuestions.map(({ key }) => key));
  const closed = (previous.openQuestions ?? []).flatMap(({ key, text, runId, writtenInRunId }) =>
    runId === undefined || open.has(key) ? [] : [{ text, runId: writtenInRunId ?? runId }],
  );
  return [...(previous.closedQuestions ?? []), ...closed].slice(-CLOSED_QUESTIONS_MAX);
}

export function shellQuestions(state: QuestionState, lastReply: LastReply | null) {
  const asked = state.openQuestions.filter((question) => isInLastReply(question, lastReply));
  return {
    openQuestions: asked
      .slice(0, 3)
      .map(({ key, summary, text, kind, firstAskedAt, messageId }) => ({
        key,
        summary,
        ...(text === summary ? {} : { text: truncate(text, SHELL_QUESTION_MAX_CHARS) }),
        kind,
        firstAskedAt,
        ...(messageId === undefined ? {} : { messageId }),
      })),
    openQuestionCount: asked.length,
    possibleQuestionAt: state.possibleQuestionAt,
  };
}
