import type { CoordinatorThreadRecord } from "@t3tools/contracts";
import { isCallKey } from "@t3tools/shared/coordinator";
import { questionDismissedTag } from "@t3tools/shared/questionDismissal";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "../models.ts";
import { isLeftToCoordinator, isRecordedQuestion } from "../threadShell.ts";
import { toSortableTimestamp } from "../threadSort.ts";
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
  /** Set for a question its provider or a subagent asks, which no question list holds. */
  readonly live?: true;
  /** Set when some are a coordinator's cards, which the question list holds too. */
  readonly cards?: {
    readonly count: number;
    /** The thread's own oldest question, null when the shell carries none. */
    readonly own: Pick<ThreadAsk, "text" | "askedAt"> | null;
  };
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
      return { kind: status, text: null, more: 0, askedAt: null };
    default:
      return null;
  }
}

type ThreadSource = EnvironmentThreadShell["source"];

function questionAsk({ source, pendingSubagentRequest }: EnvironmentThreadShell): ThreadAsk {
  const request = source.pendingRuntimeRequest;
  // Recorded questions stay listed while a run answers them, so when something else asks for the
  // input their words would name the wrong question.
  const asksElsewhere =
    request === null ? pendingSubagentRequest != null : !isRecordedQuestion(request.id);
  const questions = asksElsewhere ? [] : (source.openQuestions ?? []);
  const [first, ...others] = questions;
  if (first === undefined) {
    return {
      kind: "question",
      text: request?.question ?? null,
      more: 0,
      askedAt: request?.kind === "user_input" ? DateTime.formatIso(request.createdAt) : null,
      ...(asksElsewhere ? { live: true as const } : {}),
    };
  }
  const total = Math.max(questions.length, source.openQuestionCount ?? 0);
  const own = questions.filter(({ key }) => !isCallKey(key));
  const [firstOwn, ...otherOwn] = own;
  return {
    kind: "question",
    ...oldestOf(first, others),
    more: total - 1,
    ...(own.length === questions.length
      ? {}
      : {
          cards: {
            count: total - own.length,
            own: firstOwn === undefined ? null : oldestOf(firstOwn, otherOwn),
          },
        }),
  };
}

type OpenQuestion = NonNullable<ThreadSource["openQuestions"]>[number];

function oldestOf(first: OpenQuestion, others: ReadonlyArray<OpenQuestion>) {
  const oldest = others.reduce(
    (held, question) =>
      DateTime.toEpochMillis(question.firstAskedAt) < DateTime.toEpochMillis(held.firstAskedAt)
        ? question
        : held,
    first,
  );
  return { text: oldest.text ?? oldest.summary, askedAt: DateTime.formatIso(oldest.firstAskedAt) };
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
