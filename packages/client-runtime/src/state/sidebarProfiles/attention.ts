import type { CoordinatorThreadRecord } from "@t3tools/contracts";
import { questionDismissedTag } from "@t3tools/shared/questionDismissal";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "../models.ts";
import { isLeftToCoordinator, isRecordedQuestion, waitsOnUser } from "../threadShell.ts";
import { toSortableTimestamp } from "../threadSort.ts";
import { resolveThreadListRowStatus, waitsOnlyOnUserAction } from "../threadStatus.ts";
import { type SidebarThreadStatus, sidebarStatusCountsAsWaiting } from "./status.ts";

export interface ThreadAsk {
  readonly kind:
    | "question"
    | "possible-question"
    | "approval"
    | "action"
    | "request"
    | "decision"
    | "failed";
  /** Null when the shell does not carry the words. */
  readonly text: string | null;
  /** How many other asks of this kind wait behind this one. */
  readonly more: number;
  /** Null when the shell does not carry the time. */
  readonly askedAt: string | null;
}

/** One thing a thread waits on the person for. */
export interface WaitingAsk extends ThreadAsk {
  /** What a question list knows it by. Without one, no list can hold it. */
  readonly key?: string;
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
  if (staysWithCoordinator(thread, record)) return null;
  if (!sidebarStatusCountsAsWaiting(status)) return possibleQuestionAsk(thread.source);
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
      return wordless(status);
    default:
      return null;
  }
}

/** Everything the thread waits on the person for, the most urgent first. */
export function resolveThreadAsks(input: {
  readonly thread: EnvironmentThreadShell;
  /** The card ids of the dispatch decisions it can answer. */
  readonly decisionIds: ReadonlyArray<string>;
  readonly record?: ThreadAskInput["record"];
}): ReadonlyArray<WaitingAsk> {
  const { thread, decisionIds, record } = input;
  if (staysWithCoordinator(thread, record)) return [];
  const { source, pendingSubagentRequest } = thread;
  const statusOfRuns = resolveThreadListRowStatus({
    ...thread,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
  });
  const asksInput =
    (thread.hasPendingUserInput || pendingSubagentRequest === "user_input") &&
    !waitsOnlyOnUserAction(thread);
  return [
    ...(thread.hasPendingApprovals || pendingSubagentRequest === "approval"
      ? [approvalAsk(source)]
      : []),
    ...(asksInput ? questionAsks(thread) : []),
    ...(waitsOnUser(source) ? [actionAsk(source)] : []),
    ...decisionIds.map((key) => ({ ...wordless("decision"), key })),
    ...((thread.pendingGuestMessageCount ?? 0) > 0 ? [wordless("request")] : []),
    ...(statusOfRuns === "failed" ? [failureAsk(source)] : []),
  ];
}

const staysWithCoordinator = (thread: EnvironmentThreadShell, record: ThreadAskInput["record"]) =>
  isLeftToCoordinator(thread) && record?.waitingOn.value?.kind !== "person";

const wordless = (kind: ThreadAsk["kind"]): ThreadAsk => ({
  kind,
  text: null,
  more: 0,
  askedAt: null,
});

type ThreadSource = EnvironmentThreadShell["source"];

// Recorded questions stay listed while a run answers them, so when something else asks for the
// input their words would name the wrong question.
function recordedQuestions({ source, pendingSubagentRequest }: EnvironmentThreadShell) {
  const request = source.pendingRuntimeRequest;
  const asksElsewhere =
    request === null ? pendingSubagentRequest != null : !isRecordedQuestion(request.id);
  return [...(asksElsewhere ? [] : (source.openQuestions ?? []))].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.firstAskedAt) - DateTime.toEpochMillis(right.firstAskedAt),
  );
}

function questionAsk(thread: EnvironmentThreadShell): ThreadAsk {
  const request = thread.source.pendingRuntimeRequest;
  const questions = recordedQuestions(thread);
  const [oldest] = questions;
  if (oldest === undefined) {
    return {
      kind: "question",
      text: request?.question ?? null,
      more: 0,
      askedAt: request?.kind === "user_input" ? DateTime.formatIso(request.createdAt) : null,
    };
  }
  return {
    kind: "question",
    text: oldest.text ?? oldest.summary,
    more: Math.max(questions.length, thread.source.openQuestionCount ?? 0) - 1,
    askedAt: DateTime.formatIso(oldest.firstAskedAt),
  };
}

function questionAsks(thread: EnvironmentThreadShell): ReadonlyArray<WaitingAsk> {
  const questions = recordedQuestions(thread);
  if (questions.length === 0) return [questionAsk(thread)];
  const withoutWords =
    thread.pendingSubagentRequest === "user_input" ||
    (thread.source.openQuestionCount ?? 0) > questions.length;
  return [
    ...questions.map(({ key, summary, text, firstAskedAt }) => ({
      kind: "question" as const,
      text: text ?? summary,
      more: 0,
      askedAt: DateTime.formatIso(firstAskedAt),
      key,
    })),
    ...(withoutWords ? [wordless("question")] : []),
  ];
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
  const message = source.latestVisibleMessage;
  const text = lastQuestionLine(message?.text ?? "");
  // The server keeps the first ask's time across runs, so a message that asks dates itself.
  const asksNow = message?.role === "assistant" && text !== null;
  return {
    kind: "possible-question",
    text,
    more: 0,
    askedAt: DateTime.formatIso(asksNow ? latestRunCompletedAt : possibleQuestionAt),
  };
}

/** The server looks past closing emphasis when it detects the question, so this does too. */
function lastQuestionLine(message: string): string | null {
  const lines = message.split(/\r?\n/).map((line) => line.replace(/^[*_\s]+|[*_\s]+$/g, ""));
  return lines.filter((line) => line.endsWith("?")).at(-1) ?? null;
}
