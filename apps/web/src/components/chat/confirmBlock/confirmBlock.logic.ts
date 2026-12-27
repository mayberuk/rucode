import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

export type ConfirmGroup = "just-confirm" | "needs-your-call";

export interface ConfirmOption {
  /** As written, with "(my pick)" stripped. */
  readonly label: string;
  /** Text placed in the reply. */
  readonly reply: string;
  /** The line ended "(my pick)". */
  readonly suggested: boolean;
}

export interface ConfirmQuestion {
  /** 1..N across both groups. */
  readonly number: number;
  readonly group: ConfirmGroup;
  /** "Just confirm" or "Needs your call", as the agent wrote it. */
  readonly groupLabel: string;
  readonly text: string;
  readonly kind: "yes-no" | "choice" | "open";
  /** True only for a "Pick any:" question that has answer lines. */
  readonly multiple: boolean;
  readonly options: ReadonlyArray<ConfirmOption>;
}

export interface ConfirmSection {
  /** Text before the section, trailing whitespace trimmed; always a prefix of the input. */
  readonly body: string;
  readonly questions: ReadonlyArray<ConfirmQuestion>;
}

/** Question number to picked option indexes. */
export type ConfirmAnswers = ReadonlyMap<number, ReadonlyArray<number>>;

export interface HeldAnswer {
  readonly picks: ReadonlyArray<number>;
  readonly edits: Readonly<Record<number, string>>;
  readonly text?: string;
  readonly note?: string;
}

export type HeldAnswers = Readonly<Record<number, HeldAnswer>>;

export interface SentAnswerLine {
  readonly number: number;
  readonly picks: ReadonlyArray<SentAnswerPick>;
  readonly note?: string;
}

interface SentAnswerPick {
  readonly text: string;
  readonly edited: boolean;
}

const QUESTION_LINE =
  /^ {0,3}\*\*(Just confirm|Needs your call)\s+[—–-]\s+([1-9]\d{0,8})\.\s+(\S.*?)\*\*[ \t]*$/;
const ANSWER_LINE = /^ {0,3}- +(\S.*)$/;
const FENCE_OPENER = /^ {0,3}(?:`{3,}|~{3,})/;
const PICK_ANY_PREFIX = /^pick any:\s*/i;
const MY_PICK_SUFFIX = /\s*\(my pick\)\s*$/i;

// ConfirmBlock shows yes-no options through gt(), keyed on `reply`; these labels never render.
const YES_NO_OPTIONS: ReadonlyArray<ConfirmOption> = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- never rendered, see above
  { label: "Yes", reply: "yes", suggested: false },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- never rendered, see above
  { label: "No", reply: "no", suggested: false },
];

interface DraftQuestion {
  readonly label: string;
  readonly number: number;
  readonly text: string;
  readonly answers: string[];
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function buildQuestion(draft: DraftQuestion): ConfirmQuestion | null {
  const group: ConfirmGroup = draft.label === "Just confirm" ? "just-confirm" : "needs-your-call";
  const text = draft.text.replace(PICK_ANY_PREFIX, "").trim();
  if (text === "") return null;

  const options: ConfirmOption[] = [];
  for (const answer of draft.answers) {
    const label = answer.replace(MY_PICK_SUFFIX, "").trim();
    if (label === "") return null;
    options.push({ label, reply: label, suggested: label !== answer.trim() });
  }

  const base = { number: draft.number, group, groupLabel: draft.label, text };
  if (options.length > 0) {
    return {
      ...base,
      kind: "choice",
      multiple: PICK_ANY_PREFIX.test(draft.text),
      options,
    };
  }
  return group === "just-confirm"
    ? { ...base, kind: "yes-no", multiple: false, options: YES_NO_OPTIONS }
    : { ...base, kind: "open", multiple: false, options: [] };
}

export function parseConfirmSection(text: string): ConfirmSection | null {
  if (!text.includes("**Just confirm") && !text.includes("**Needs your call")) return null;

  // Offsets come from the original text so `body` stays a prefix of it; matching ignores "\r".
  const rawLines = text.split("\n");
  const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

  let start = lines.length;
  while (
    start > 0 &&
    (isBlank(lines[start - 1]!) ||
      QUESTION_LINE.test(lines[start - 1]!) ||
      ANSWER_LINE.test(lines[start - 1]!))
  ) {
    start -= 1;
  }
  while (start < lines.length && isBlank(lines[start]!)) start += 1;
  if (start >= lines.length || !QUESTION_LINE.test(lines[start]!)) return null;

  let fenceLines = 0;
  for (let index = 0; index < start; index += 1) {
    if (FENCE_OPENER.test(lines[index]!)) fenceLines += 1;
  }
  if (fenceLines % 2 === 1) return null;

  const drafts: DraftQuestion[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    const questionMatch = QUESTION_LINE.exec(line);
    if (questionMatch) {
      drafts.push({
        label: questionMatch[1]!,
        number: Number(questionMatch[2]),
        text: questionMatch[3]!,
        answers: [],
      });
      continue;
    }
    const answerMatch = ANSWER_LINE.exec(line);
    if (answerMatch) drafts[drafts.length - 1]!.answers.push(answerMatch[1]!);
  }

  const questions: ConfirmQuestion[] = [];
  for (const [index, draft] of drafts.entries()) {
    if (draft.number !== index + 1) return null;
    const built = buildQuestion(draft);
    if (!built) return null;
    questions.push(built);
  }

  const offset = rawLines.slice(0, start).reduce((sum, line) => sum + line.length + 1, 0);
  return { body: text.slice(0, offset).trimEnd(), questions };
}

export function toggleConfirmAnswer(
  question: ConfirmQuestion,
  answers: ConfirmAnswers,
  optionIndex: number,
): ConfirmAnswers {
  const current = answers.get(question.number) ?? [];
  const next = togglePick(question, current, optionIndex);
  if (next === current) return answers;

  const result = new Map(answers);
  if (next.length === 0) result.delete(question.number);
  else result.set(question.number, next);
  return result;
}

const NO_ANSWER = "(no answer)";
const SENT_ANSWER_LINE = /^(\d+)\. (.*)$/;
const SENT_NOTE_LINE = /^   note: (.*)$/;

function isOptionIndex(question: ConfirmQuestion, index: number): boolean {
  return (
    question.kind !== "open" &&
    Number.isInteger(index) &&
    index >= 0 &&
    index < question.options.length
  );
}

function togglePick(
  question: ConfirmQuestion,
  picks: ReadonlyArray<number>,
  optionIndex: number,
): ReadonlyArray<number> {
  if (!isOptionIndex(question, optionIndex)) return picks;
  const picked = picks.includes(optionIndex);
  if (!question.multiple) return picked ? [] : [optionIndex];
  return picked
    ? picks.filter((index) => index !== optionIndex)
    : [...picks, optionIndex].toSorted((a, b) => a - b);
}

const NO_HELD_ANSWER: HeldAnswer = { picks: [], edits: {} };

function withHeldAnswer(held: HeldAnswers, number: number, answer: HeldAnswer): HeldAnswers {
  if (
    answer.picks.length === 0 &&
    Object.keys(answer.edits).length === 0 &&
    !answer.text &&
    !answer.note
  ) {
    if (!Object.hasOwn(held, number)) return held;
    const { [number]: _removed, ...remaining } = held;
    return remaining;
  }
  return { ...held, [number]: answer };
}

export function toggleHeldPick(
  question: ConfirmQuestion,
  held: HeldAnswers,
  optionIndex: number,
): HeldAnswers {
  const current = held[question.number] ?? NO_HELD_ANSWER;
  const picks = togglePick(question, current.picks, optionIndex);
  if (picks === current.picks) return held;
  return withHeldAnswer(held, question.number, { ...current, picks });
}

/**
 * Holds `value` as an option's edited text and selects that option. An empty edit, or one equal
 * to the option's label, drops the edit and leaves the picks alone.
 */
export function editHeldOption(
  question: ConfirmQuestion,
  held: HeldAnswers,
  optionIndex: number,
  value: string,
): HeldAnswers {
  if (!isOptionIndex(question, optionIndex)) return held;
  const current = held[question.number] ?? NO_HELD_ANSWER;
  const { [optionIndex]: _previous, ...edits } = current.edits;
  const edit = value.trim();
  if (edit === "" || edit === question.options[optionIndex]!.label) {
    if (!Object.hasOwn(current.edits, optionIndex)) return held;
    return withHeldAnswer(held, question.number, { ...current, edits });
  }
  const picks = current.picks.includes(optionIndex)
    ? current.picks
    : question.multiple
      ? [...current.picks, optionIndex].toSorted((a, b) => a - b)
      : [optionIndex];
  return withHeldAnswer(held, question.number, {
    ...current,
    picks,
    edits: { ...edits, [optionIndex]: edit },
  });
}

export function setHeldText(
  question: ConfirmQuestion,
  held: HeldAnswers,
  text: string,
): HeldAnswers {
  if (question.kind !== "open") return held;
  const { text: _previous, ...current } = held[question.number] ?? NO_HELD_ANSWER;
  return withHeldAnswer(held, question.number, text === "" ? current : { ...current, text });
}

/** Holds a trimmed note on a question; a blank note removes it. */
export function setHeldNote(
  question: ConfirmQuestion,
  held: HeldAnswers,
  note: string,
): HeldAnswers {
  const { note: _previous, ...current } = held[question.number] ?? NO_HELD_ANSWER;
  const trimmed = note.trim();
  return withHeldAnswer(
    held,
    question.number,
    trimmed === "" ? current : { ...current, note: trimmed },
  );
}

export function isQuestionAnswered(question: ConfirmQuestion, answer: HeldAnswer | undefined) {
  return question.kind === "open"
    ? Boolean(answer?.text?.trim())
    : (answer?.picks.some((index) => isOptionIndex(question, index)) ?? false);
}

export function answeredCount(
  questions: ReadonlyArray<ConfirmQuestion>,
  held: HeldAnswers,
): number {
  return questions.filter((question) => isQuestionAnswered(question, held[question.number])).length;
}

/** The first unanswered question after `number`, wrapping to the start; null when all are answered. */
export function nextUnansweredQuestion(
  questions: ReadonlyArray<ConfirmQuestion>,
  held: HeldAnswers,
  number: number,
): number | null {
  const unanswered = questions.filter(
    (question) =>
      question.number !== number && !isQuestionAnswered(question, held[question.number]),
  );
  return (unanswered.find((question) => question.number > number) ?? unanswered[0])?.number ?? null;
}

function singleLine(value: string | undefined): string {
  return value?.trim().replace(/[\r\n\u2028\u2029]+/g, " ") ?? "";
}

function optionText(question: ConfirmQuestion, option: ConfirmOption): string {
  return question.kind === "yes-no" ? option.reply : option.label;
}

function formatEditedOption(label: string, edit: string): string {
  if (!edit.startsWith(label)) return `${edit} (edited from '${label}')`;
  const addition = edit.slice(label.length).replace(/^[\s,;:—-]+/, "");
  return `${edit} (edited: '${addition}')`;
}

export function buildAnswersBlock(
  questions: ReadonlyArray<ConfirmQuestion>,
  held: HeldAnswers,
): string {
  let include = false;
  const lines: string[] = [];

  for (const question of questions) {
    const heldAnswer = held[question.number];
    let answer = NO_ANSWER;
    if (heldAnswer && question.kind === "open") {
      const text = singleLine(heldAnswer.text);
      if (text) answer = `"${text}"`;
    } else if (heldAnswer) {
      const picks: string[] = [];
      for (const [index, option] of question.options.entries()) {
        const edit = singleLine(heldAnswer.edits[index]);
        if (edit) include = true;
        if (heldAnswer.picks.includes(index)) {
          picks.push(edit ? formatEditedOption(option.label, edit) : optionText(question, option));
        }
      }
      if (picks.length > 0) {
        include = true;
        answer = picks.join("; ");
      }
    }

    const note = singleLine(heldAnswer?.note);
    if (answer !== NO_ANSWER || note) include = true;
    lines.push(`${question.number}. ${answer}`);
    if (note) lines.push(`   note: ${note}`);
  }

  return include ? lines.join("\n") : "";
}

function matchPicks(
  question: ConfirmQuestion,
  text: string,
  format: "current" | "legacy" | "edited",
): SentAnswerPick[] | null {
  const separator = format === "legacy" ? ", " : "; ";
  const failedFrom = new Map<number, number>();

  function match(start: number, from: number): SentAnswerPick[] | null {
    if ((failedFrom.get(start) ?? Infinity) <= from) return null;

    function finish(pick: SentAnswerPick, end: number, next: number) {
      if (end === text.length) return [pick];
      if (!question.multiple || !text.startsWith(separator, end)) return null;
      const rest = match(end + separator.length, next);
      return rest === null ? null : [pick, ...rest];
    }

    for (let index = from; index < question.options.length; index += 1) {
      const option = question.options[index]!;
      const reply = format === "legacy" ? option.reply : optionText(question, option);
      if (text.startsWith(reply, start)) {
        const picks = finish({ text: reply, edited: false }, start + reply.length, index + 1);
        if (picks !== null) return picks;
      }
      if (format !== "edited") continue;

      for (
        let marker = text.indexOf(" (edited", start + 1);
        marker !== -1;
        marker = text.indexOf(" (edited", marker + 1)
      ) {
        const edit = text.slice(start, marker);
        if (edit.trim() !== edit) continue;
        const formatted = formatEditedOption(option.label, edit);
        if (!text.startsWith(formatted, start)) continue;
        const picks = finish({ text: edit, edited: true }, start + formatted.length, index + 1);
        if (picks !== null) return picks;
      }
    }
    failedFrom.set(start, from);
    return null;
  }

  return match(0, 0);
}

function parseAnswerPicks(question: ConfirmQuestion, answer: string): SentAnswerPick[] | null {
  if (answer === NO_ANSWER) return [];
  if (question.kind === "open") {
    return answer.length > 2 && answer.startsWith('"') && answer.endsWith('"')
      ? [{ text: answer.slice(1, -1), edited: false }]
      : null;
  }
  return (
    matchPicks(question, answer, "current") ??
    matchPicks(question, answer, "legacy") ??
    (answer.includes(" (edited") ? matchPicks(question, answer, "edited") : null)
  );
}

export function splitSentAnswerText(
  text: string,
  citations = text.startsWith("[") ? collectAssistantCitations(text) : [],
) {
  let prefixEnd = 0;
  let citationCount = 0;
  for (const { start, end } of citations) {
    const separator = citationCount === 0 ? /^$/ : /^\r?\n$/;
    if (!separator.test(text.slice(prefixEnd, start))) break;
    prefixEnd = end;
    citationCount += 1;
  }
  const separator = prefixEnd > 0 ? /^\r?\n\r?\n/.exec(text.slice(prefixEnd)) : null;
  return separator === null
    ? { answerText: text, leadingCitations: "", leadingCitationCount: 0 }
    : {
        answerText: text.slice(prefixEnd + separator[0].length),
        leadingCitations: text.slice(0, prefixEnd),
        leadingCitationCount: citationCount,
      };
}

export function parseSentAnswers(
  questions: ReadonlyArray<ConfirmQuestion>,
  text: string,
): { readonly lines: ReadonlyArray<SentAnswerLine>; readonly ownText: string } | null {
  const byNumber = new Map(questions.map((question) => [question.number, question]));
  const rawLines = text.split("\n");
  const lines: SentAnswerLine[] = [];
  let previous = 0;
  let index = 0;
  while (index < rawLines.length) {
    const line = rawLines[index]!.replace(/\r$/, "");
    if (isBlank(line)) break;
    const match = SENT_ANSWER_LINE.exec(line);
    if (!match) return null;

    const number = Number(match[1]);
    const question = byNumber.get(number);
    if (!question || number <= previous) return null;

    const picks = parseAnswerPicks(question, match[2]!);
    if (picks === null) return null;

    index += 1;
    const note = SENT_NOTE_LINE.exec(rawLines[index]?.replace(/\r$/, "") ?? "");
    if (note) index += 1;
    lines.push({ number, picks, ...(note ? { note: note[1]! } : {}) });
    previous = number;
  }

  return lines.length > 0 ? { lines, ownText: rawLines.slice(index + 1).join("\n") } : null;
}

export interface InlineSegment {
  readonly text: string;
  readonly code: boolean;
}

/** Splits agent text on backtick spans; an unpaired backtick stays plain text. */
export function splitInlineCode(text: string): ReadonlyArray<InlineSegment> {
  return text
    .split(/`([^`]+)`/)
    .map((part, index) => ({ text: part, code: index % 2 === 1 }))
    .filter((segment) => segment.text !== "");
}

/**
 * Only the latest finished confirm section can be answered, and only until its reply is sent.
 */
export function latestConfirmMessageId(
  items: ReadonlyArray<{
    readonly item: {
      readonly type: string;
      readonly messageId?: string;
      readonly text?: string;
      readonly streaming?: boolean;
    };
  }>,
): string | null {
  let nextUserText: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const { item } = items[index]!;
    if (item.type === "user_message") {
      nextUserText = item.text;
      continue;
    }
    if (item.type !== "assistant_message") continue;

    const reply = nextUserText;
    nextUserText = undefined;
    if (item.messageId === undefined || item.streaming || item.text === undefined) continue;

    const section = parseConfirmSection(item.text);
    if (section === null) continue;
    if (reply !== undefined) {
      const { answerText } = splitSentAnswerText(reply);
      if (parseSentAnswers(section.questions, answerText) !== null) return null;
    }
    return item.messageId;
  }
  return null;
}

const UNANSWERED_RUN: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/**
 * Whether the person still owes the reply's questions an answer. Any message they send counts as
 * one, as it does on the server, unless its run ended without a reply.
 */
export function questionsStillWait(
  replyText: string,
  laterItems: ReadonlyArray<OrchestrationV2TurnItem>,
  {
    thread,
    runs,
  }: {
    readonly thread: Pick<OrchestrationV2AppThread, "openQuestions" | "dismissedQuestionKeys">;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  },
): boolean {
  const waiting = (thread.openQuestions ?? []).filter(({ text }) => replyText.includes(text));
  const answer = laterItems.findLast((item) => {
    if (item.type !== "user_message") return false;
    if (item.createdBy !== "user" || item.scheduledTaskId !== undefined) return false;
    const run = runs.find(({ id }) => id === item.runId);
    return run === undefined || !UNANSWERED_RUN.has(run.status);
  });
  if (answer !== undefined) {
    return waiting.some(({ runId }) => runId !== undefined && runId === answer.runId);
  }
  return waiting.length > 0 || !thread.dismissedQuestionKeys?.length;
}

/** A run's questions are recorded just after it ends, and until then none of them is open. */
const RECORDING_MS = 10_000;

/**
 * Whether the reply's questions ended without the person writing here, such as on a coordinator's
 * card. When the next message is theirs the buttons stay, since it can be about something else.
 */
export function questionsEndedElsewhere(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  messageId: string,
  {
    thread,
    runs,
  }: {
    readonly thread: Pick<OrchestrationV2AppThread, "openQuestions">;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "completedAt">>;
  },
  nowMs: number,
): boolean {
  const index = items.findLastIndex(
    (item) => item.type === "assistant_message" && item.messageId === messageId,
  );
  const reply = items[index];
  // A server that records no questions never sends the list, not even an empty one.
  if (reply?.type !== "assistant_message" || thread.openQuestions === undefined) return false;
  const run = runs.find(({ id }) => id === reply.runId);
  if (run?.status !== "completed" || run.completedAt === null) return false;
  if (nowMs - run.completedAt.epochMilliseconds < RECORDING_MS) return false;
  if (thread.openQuestions.some(({ text }) => reply.text.includes(text))) return false;
  const later = items.slice(index + 1);
  // Only a run's last reply is read for questions.
  if (later.some((item) => item.type === "assistant_message" && item.runId === reply.runId))
    return false;
  const next = later.find((item) => item.type === "user_message");
  return next?.createdBy !== "user" || next.scheduledTaskId !== undefined;
}
