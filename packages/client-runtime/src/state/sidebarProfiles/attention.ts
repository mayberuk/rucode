import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import type { QuestionInboxItem } from "@t3tools/contracts/questionInbox";
import { questionDismissedTag } from "@t3tools/shared/questionDismissal";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "../models.ts";
import {
  dismissibleQuestionKeys,
  isHeldForInput,
  isLeftToCoordinator,
  isRecordedQuestion,
} from "../threadShell.ts";
import { toSortableTimestamp } from "../threadSort.ts";
import type { SidebarThreadStatus } from "./status.ts";

export interface ThreadAsk {
  readonly kind:
    | "question"
    | "possible-question"
    | "approval"
    | "action"
    | "request"
    | "decision"
    | "held"
    | "failed";
  /** Null when the shell does not carry the words. */
  readonly text: string | null;
  /** How many other asks of this kind wait behind this one. */
  readonly more: number;
  /** Null when the shell does not carry the time. */
  readonly askedAt: string | null;
  /** The message that asks it, when the shell names one. */
  readonly messageId?: MessageId;
}

export interface ThreadAskInput {
  readonly thread: EnvironmentThreadShell;
  /** The row status, already resolved with `resolveSidebarRowStatus`. */
  readonly status: SidebarThreadStatus;
  /** The overseeing coordinator's record of this thread, when there is one. */
  readonly record?: Pick<CoordinatorThreadRecord, "waitingOn"> | null | undefined;
}

/** What the thread waits on the person for, or null when nothing does. */
export function resolveThreadAsk(input: ThreadAskInput): ThreadAsk | null {
  const { thread, status, record } = input;
  if (isLeftToCoordinator(thread) && record?.waitingOn.value?.kind !== "person") return null;
  return resolveWaitingAsk(thread, status) ?? possibleQuestionAsk(thread.source);
}

/** The thread as it reads without the recorded questions that `isHeld` says are asked elsewhere. */
export function withoutQuestions(
  thread: EnvironmentThreadShell,
  isHeld: (key: string) => boolean,
): EnvironmentThreadShell {
  const { openQuestions = [], openQuestionCount, pendingRuntimeRequest } = thread.source;
  const kept = openQuestions.filter(({ key }) => !isHeld(key));
  if (kept.length === openQuestions.length) return thread;
  const count = (openQuestionCount ?? openQuestions.length) - openQuestions.length + kept.length;
  const source = { ...thread.source, openQuestions: kept, openQuestionCount: count };
  if (count > 0) return { ...thread, source };
  const request = isRecordedQuestion(pendingRuntimeRequest?.id ?? null)
    ? null
    : pendingRuntimeRequest;
  const rest = { ...source, pendingRuntimeRequest: request, possibleQuestionAt: null };
  return { ...thread, hasPendingUserInput: isHeldForInput(rest), source: rest };
}

/** What a waiting row status waits for, also on a thread left to its coordinator. */
export function resolveWaitingAsk(
  thread: EnvironmentThreadShell,
  status: SidebarThreadStatus,
): ThreadAsk | null {
  switch (status) {
    case "approval":
      return approvalAsk(thread.source);
    case "input":
      return questionAsk(thread);
    case "action":
      return actionAsk(thread.source);
    case "failed":
      return failureAsk(thread.source);
    case "request":
    case "decision":
    case "held":
      return { kind: status, text: null, more: 0, askedAt: null };
    default:
      return null;
  }
}

/** Whether the row shows a guess that the last reply asked something, which only a tag dismisses. */
export const hasPossibleQuestion = (source: ThreadSource) => possibleQuestionAsk(source) !== null;

/** How many questions a thread's menu offers to dismiss. */
export const dismissibleQuestionCount = (source: ThreadSource) =>
  dismissibleQuestionKeys(source).length + (hasPossibleQuestion(source) ? 1 : 0);

type ListedQuestion = Pick<QuestionInboxItem, "source" | "question" | "decision">;

/** What a waiting thread asks besides its questions in `listed`, or null when they are all there. */
export function askBesidesListed(
  thread: EnvironmentThreadShell,
  ask: ThreadAsk,
  listed: ReadonlyArray<ListedQuestion>,
): ThreadAsk | null {
  if (listed.length === 0) return ask;
  if (ask.kind === "decision")
    return listed.some(({ decision }) => decision !== undefined) ? null : ask;
  const questions = ask.kind === "question" ? recordedQuestions(thread) : [];
  if (questions.length === 0) return ask;
  const unlisted = questions.filter((question) => !isOnList(question, listed));
  if (unlisted.length > 0) return questionAsk(thread, unlisted);
  // The shell carries only the first few, and the words of the rest are unknown.
  const { openQuestionCount, pendingRuntimeRequest } = thread.source;
  return pendingRuntimeRequest?.callCardsOnly || (openQuestionCount ?? 0) <= questions.length
    ? null
    : { ...ask, text: null };
}

type ThreadSource = EnvironmentThreadShell["source"];
type OpenQuestion = NonNullable<ThreadSource["openQuestions"]>[number];

const CARD_KEY = "call-";

/** An agent's text as the sidebar and the questions list show it, without its Markdown. */
export const bareText = (text: string) => text.replace(/[*`]/g, "").replace(/\s+/g, " ").trim();

function isOnList(
  { key, summary, text }: OpenQuestion,
  listed: ReadonlyArray<ListedQuestion>,
): boolean {
  const asked = bareText(text ?? summary);
  const start = asked.replace(/(?:\.\.\.|…)$/, "");
  const isCard = key.startsWith(CARD_KEY);
  return listed.some(({ question, source }) => {
    if (isCard && source !== "call") return false;
    const shown = bareText(question);
    return start === asked ? shown === asked : shown.startsWith(start);
  });
}

// Recorded questions stay on the shell while a run answers them, so when something else asks for
// the input their words would name the wrong question.
function recordedQuestions({ source, pendingSubagentRequest }: EnvironmentThreadShell) {
  const request = source.pendingRuntimeRequest;
  const asksElsewhere =
    request === null ? pendingSubagentRequest != null : !isRecordedQuestion(request.id);
  return asksElsewhere ? [] : (source.openQuestions ?? []);
}

function questionAsk(
  thread: EnvironmentThreadShell,
  questions: ReadonlyArray<OpenQuestion> = recordedQuestions(thread),
): ThreadAsk {
  const { source } = thread;
  const request = source.pendingRuntimeRequest;
  const [first, ...others] = questions;
  if (first === undefined) {
    return {
      kind: "question",
      text: request?.question ?? null,
      more: 0,
      askedAt: request?.kind === "user_input" ? DateTime.formatIso(request.createdAt) : null,
    };
  }
  const oldest = others.reduce(
    (held, question) =>
      DateTime.toEpochMillis(question.firstAskedAt) < DateTime.toEpochMillis(held.firstAskedAt)
        ? question
        : held,
    first,
  );
  return {
    kind: "question",
    text: bareText(oldest.text ?? oldest.summary),
    more: Math.max(questions.length, source.openQuestionCount ?? 0) - 1,
    askedAt: DateTime.formatIso(oldest.firstAskedAt),
    ...(oldest.messageId === undefined ? {} : { messageId: oldest.messageId }),
  };
}

function approvalAsk({ pendingRuntimeRequest: request }: ThreadSource): ThreadAsk {
  // A subagent's approval can outrank this thread's own question, whose time is not the approval's.
  const isOwn =
    request !== null && request.kind !== "user_input" && request.kind !== "auth_refresh";
  return {
    kind: "approval",
    text: null,
    more: 0,
    askedAt: isOwn ? DateTime.formatIso(request.createdAt) : null,
  };
}

function actionAsk(source: ThreadSource): ThreadAsk {
  const tasks = (source.pendingBackgroundTasks ?? []).filter(
    (task) => task.needsUserAction === true,
  );
  const askedAtMs = (task: (typeof tasks)[number]) =>
    toSortableTimestamp(task.needsUserActionAt) ?? Number.POSITIVE_INFINITY;
  const [first, ...others] = tasks;
  const oldest = others.reduce(
    (held, task) => (held !== undefined && askedAtMs(task) >= askedAtMs(held) ? held : task),
    first,
  );
  return {
    kind: "action",
    text: oldest?.description ?? null,
    more: others.length,
    askedAt: oldest?.needsUserActionAt ?? null,
  };
}

function failureAsk(source: ThreadSource): ThreadAsk {
  const completedAt = source.status === "failed" ? source.latestRunCompletedAt : null;
  return {
    kind: "failed",
    text: source.lastError ?? null,
    more: 0,
    askedAt: completedAt == null ? null : DateTime.formatIso(completedAt),
  };
}

function possibleQuestionAsk(source: ThreadSource): ThreadAsk | null {
  const { latestRunCompletedAt, possibleQuestionAt } = source;
  if (possibleQuestionAt == null || latestRunCompletedAt == null) return null;
  if ((source.openQuestions ?? []).length > 0 || (source.openQuestionCount ?? 0) > 0) return null;
  if (source.tags?.includes(questionDismissedTag(latestRunCompletedAt))) return null;
  if (wroteToEndedRun(source)) return null;
  const message = source.latestVisibleMessage;
  const text = lastQuestionLine(message?.text ?? "");
  // The server keeps the first ask's time across runs, so a message that asks dates itself.
  const asksNow = message?.role === "assistant" && text !== null;
  return {
    kind: "possible-question",
    text,
    more: 0,
    askedAt: DateTime.formatIso(asksNow ? latestRunCompletedAt : possibleQuestionAt),
    ...(asksNow ? { messageId: message.id } : {}),
  };
}

/** A run that stopped or failed still took the person's answer, unless it never started. */
function wroteToEndedRun(source: ThreadSource): boolean {
  const { status, latestRunRequestedAt, latestRunStartedAt, latestUserAuthoredMessageAt } = source;
  if (status !== "failed" && status !== "interrupted" && status !== "cancelled") return false;
  if (status === "cancelled" && latestRunStartedAt == null) return false;
  return (
    latestRunRequestedAt != null &&
    latestUserAuthoredMessageAt != null &&
    DateTime.isGreaterThanOrEqualTo(latestUserAuthoredMessageAt, latestRunRequestedAt)
  );
}

/** The server looks past closing emphasis when it detects the question, so this does too. */
function lastQuestionLine(message: string): string | null {
  const lines = message.split(/\r?\n/).map((line) => line.replace(/^[*_\s]+|[*_\s]+$/g, ""));
  const question = lines.filter((line) => line.endsWith("?")).at(-1);
  return question === undefined ? null : bareText(question);
}
