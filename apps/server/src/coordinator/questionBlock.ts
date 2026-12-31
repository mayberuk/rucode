// The one place that lays out a driver's question. Plain `Label: text` lines and a tab for a
// continued line: aligned columns cost the reader tokens and say nothing more.
import type {
  CoordinatorSentMessage,
  ReportStatusParameters,
  WakeItem,
} from "@t3tools/contracts/coordinator";
import { parseClosingQuestions } from "@t3tools/shared/closingQuestions";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const TITLE_MAX = 80;
const LAST_MESSAGE_MAX = 300;

export const clock = (iso: string) =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (time) => `${DateTime.formatIso(time).slice(11, 16)}Z`,
  });

/** For what may be days old. */
export const dayTime = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;

export const optionLine = (answer: string, index: number) =>
  `Option ${String.fromCharCode(65 + index)}: ${answer}`;

/** The report form as the question's own text, so nothing downstream has to know about the form. */
export function writtenForm(
  report: NonNullable<ReportStatusParameters["report"]>,
  detail: string | undefined,
) {
  const { headline, options = [], pick, withoutAnswer, answerBy, stopped } = report;
  const stated = (label: string, value: string | undefined) =>
    value === undefined ? [] : [`${label}: ${oneLine(value)}`];
  return [
    oneLine(headline),
    // One line, so the driver's free text cannot pose as one of the form's labels.
    ...(detail === undefined || detail === headline ? [] : [oneLine(detail)]),
    ...options.map((option, index) => optionLine(oneLine(option), index)),
    ...stated("Driver's pick", pick),
    ...stated("If no answer", withoutAnswer),
    ...stated("Decide by", answerBy),
    ...stated("Blocked", stopped),
  ].join("\n");
}

const unbolded = (text: string) => text.replaceAll("**", "").trim();
const FIRST_QUESTION = /\*\*(?:Just confirm|Needs your call)/;

/** The stored copy of a question written in a reply is cut and leaves its answers out. */
export function writtenQuestion(message: string, stored: string) {
  const questions = parseClosingQuestions(message)?.questions ?? [];
  const key = stored.trim();
  // A prefix only for a cut copy: "Merge it?" also begins "Merge it? Or wait?".
  const asked =
    questions.find(({ text }) => unbolded(text) === key) ??
    questions.find(({ text }) => unbolded(text).startsWith(key));
  if (asked === undefined) {
    // No buttons to take apart, so everything from the first question on goes along.
    const from = message.search(FIRST_QUESTION);
    return from < 0 ? stored : message.slice(from).trim();
  }
  return [
    unbolded(asked.text),
    ...(asked.explanation === undefined ? [] : [asked.explanation]),
    ...asked.answers.map(optionLine),
  ].join("\n");
}

export const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const NEEDS = {
  answer: "needs an answer",
  decision: "needs a decision",
  review: "needs a review",
  unblock: "needs unblocking",
} as const;

const MESSAGE_LABELS: Record<CoordinatorSentMessage["kind"], string> = {
  answer: "Your last answer",
  directive: "Your last directive",
  "heads-up": "Your last heads-up",
  message: "Your last message",
};

// A continued line starts with a tab, so a driver's text cannot pose as a label or another item.
const field = (label: string, text: string) =>
  `${label}: ${text
    .trim()
    .split(/\r\n|[\r\n\u2028\u2029]/u)
    .join("\n\t")}`;

/** `item` must carry a question. */
export function questionBlock(item: WakeItem) {
  const { question, threadId } = item;
  if (question === undefined) return "";
  const title = truncate(oneLine(item.threadTitle ?? threadId ?? "host"), TITLE_MAX);
  const times = item.count > 1 ? ` (${item.count} times)` : "";
  const asks = question.needs === undefined ? "asks a question" : NEEDS[question.needs];
  const { lastMessage, latestCommit, failingCheck } = question.added ?? {};
  const added = [
    ...(lastMessage === undefined
      ? []
      : [
          `${MESSAGE_LABELS[lastMessage.kind]} (${dayTime(lastMessage.at)}): ${truncate(oneLine(lastMessage.text), LAST_MESSAGE_MAX)}`,
        ]),
    ...(latestCommit === undefined ? [] : [`Latest commit: ${oneLine(latestCommit)}`]),
    ...(failingCheck === undefined ? [] : [`Failing check: ${oneLine(failingCheck)}`]),
  ];
  return [
    `${title}${threadId === null ? "" : ` (${oneLine(threadId)})`} ${asks}${times} [${item.ruleId}; ${item.source} at ${clock(item.observedAt)}]`,
    field("Question", question.text),
    ...(added.length === 0 ? [] : ["Added by RuCode", ...added]),
  ].join("\n");
}
