export type ClosingQuestionLabel = "Just confirm" | "Needs your call";

export interface ClosingQuestion {
  readonly number: number;
  readonly label: ClosingQuestionLabel;
  /** As written between the bold markers. */
  readonly text: string;
  /** The "- " answer lines without their dash. */
  readonly answers: ReadonlyArray<string>;
  /** Markdown the agent wrote around the question and its answers. */
  readonly explanation?: string;
  /** Its list may not be answers, so `explanation` holds the list and `answers` is empty. */
  readonly unclearAnswers?: true;
}

export interface ClosingQuestions {
  /** Text before the first question, trailing whitespace trimmed; always a prefix of the input. */
  readonly body: string;
  readonly questions: ReadonlyArray<ClosingQuestion>;
}

const QUESTION_START =
  /^ {0,3}\*\*(Just confirm|Needs your call)(?:[ \t]+[—–-]|[ \t]*:)[ \t]*([1-9]\d{0,8})\.(?!\d)/;
/** A question under the label of the one before it: "**2. Which order?**". */
const UNLABELLED_START = /^ {0,3}\*\*([1-9]\d{0,8})\.(?=[ \t]+\S)/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ANSWER_LINE = /^ {0,3}- +(\S.*)$/;
const EMPTY_ANSWER_LINE = /^ {0,3}-[ \t]*$/;
const ANSWER_CONTINUATION = /^ {2,}(?![-*+•][ \t]|\d+[.)][ \t])\S/;
const OTHER_LIST_LINE = /^\s*(?:[*+•]|\d+[.)])[ \t]+\S/;
const SECTION_LINE = /^ {0,3}(?:#{1,6}[ \t]|(?:[-*_][ \t]*){3,}$|\*\*(?:(?!\*\*).)+\*\*:?[ \t]*$)/;
const BLOCK_LINE = /^ {0,3}(?:[>|]|`{3,}|~{3,})/;
const PLACEHOLDER = /^(?:…|\.{3}|\[[^\]]*\]|<[^>]*>)$/;
const MY_PICK = /\(my pick\b/i;
const ONLY_MY_PICK = /^\s*\(my pick\)\s*$/i;

/** The longest text agents wrote after a closing question was 423 characters (December 2026). */
const CLOSING_TEXT_MAX_CHARS = 500;
const TEXT_BETWEEN_QUESTIONS_MAX_CHARS = 1_000;

interface Header {
  readonly line: number;
  readonly label: ClosingQuestionLabel;
  readonly number: number;
  readonly text: string;
  readonly tail: string;
  readonly closed: boolean;
}

/** Splits at the marker that closes the question, past bold words inside it. */
function splitAtClosingBold(rest: string) {
  let depth = 1;
  for (const { index } of rest.matchAll(/\*\*/g)) {
    const before = rest[index - 1] ?? " ";
    const after = rest[index + 2] ?? " ";
    const opens = /\s/.test(before) && /\S/.test(after);
    depth += opens ? 1 : -1;
    if (depth > 0) continue;
    const text = rest.slice(0, index).trim();
    const tail = rest.slice(index + 2).trim();
    // "Use A** or **B?**" is one question.
    if (tail.endsWith("**") && !text.endsWith("?")) break;
    return { text, tail, closed: true };
  }
  const last = rest.lastIndexOf("**");
  if (last === -1) return { text: rest.trim(), tail: "", closed: false };
  return { text: rest.slice(0, last).trim(), tail: rest.slice(last + 2).trim(), closed: true };
}

function readHeader(line: string, index: number, previous: Header | undefined): Header | null {
  const labelled = QUESTION_START.exec(line);
  const unlabelled = labelled === null ? UNLABELLED_START.exec(line) : null;
  const start = labelled ?? unlabelled;
  if (start === null) return null;
  const number = Number(labelled ? labelled[2] : start[1]);
  if (unlabelled && number !== (previous?.number ?? Infinity) + 1) return null;
  const label = labelled ? (labelled[1] as ClosingQuestionLabel) : previous!.label;

  const rest = line.slice(start[0].length);
  const { text, tail, closed } = rest.startsWith("**")
    ? { text: rest.slice(2).trim(), tail: "", closed: true }
    : splitAtClosingBold(rest);
  const asked = text.replace(/^pick any:/i, "").trim();
  if (asked === "" || PLACEHOLDER.test(asked)) return null;
  // "**2. Release** goes out tonight." is a list item.
  if (unlabelled && tail !== "" && !text.includes("?")) return null;
  return { line: index, label, number, text, tail, closed };
}

interface Block extends Pick<ClosingQuestion, "answers" | "explanation" | "unclearAnswers"> {
  readonly closingText: string;
}

/** Null when the lines after the question belong to a longer message, not to the question. */
function readBlock(
  header: Header,
  lines: ReadonlyArray<string>,
  fenced: ReadonlySet<number>,
  isLast: boolean,
): Block | null {
  const answers: string[] = [];
  const before: string[] = [];
  const after: string[] = [];
  let unclear = false;
  let sinceAnswer = "";
  for (const [offset, line] of lines.entries()) {
    const index = header.line + 1 + offset;
    const isBlank = line.trim() === "";
    if (fenced.has(index) || BLOCK_LINE.test(line)) {
      if (isLast) return null;
    } else {
      if (SECTION_LINE.test(line)) return null;
      const answer = ANSWER_LINE.exec(line)?.[1];
      if (answer !== undefined || EMPTY_ANSWER_LINE.test(line)) {
        if (answer === undefined || ONLY_MY_PICK.test(answer)) unclear = true;
        if (sinceAnswer.trim() !== "" && answers.length > 0) unclear = true;
        answers.push(answer ?? "");
        sinceAnswer = "";
        continue;
      }
      if (answers.length > 0 && sinceAnswer === "" && ANSWER_CONTINUATION.test(line)) {
        answers.push(`${answers.pop()!.trimEnd()} ${line.trim()}`);
        continue;
      }
      if (answers.length === 0 && OTHER_LIST_LINE.test(line)) unclear = true;
    }
    if (!header.closed && offset === 0 && !isBlank) return null;
    if (answers.length > 0) sinceAnswer += `${line}\n`;
    (answers.length > 0 ? after : before).push(line);
  }

  const textOf = (part: ReadonlyArray<string>) =>
    part
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd();
  const lead = [header.tail, textOf(before)].filter(Boolean).join("\n\n");
  // "Left to do:" and a list can follow a question that has no answers of its own.
  const mayIntroduceOtherList = textOf(before) !== "" || header.tail.endsWith(":");
  if (answers.length > 0 && mayIntroduceOtherList && !answers.some((text) => MY_PICK.test(text))) {
    unclear = true;
  }
  const closing = textOf(after);
  const closingText = answers.length > 0 ? closing : textOf(before);
  if (isLast && !unclear && /\n[ \t]*\n/.test(closingText)) return null;
  const explanation = unclear
    ? [header.tail, textOf(lines)].filter(Boolean).join("\n\n")
    : [lead, closing].filter(Boolean).join("\n\n");
  if (explanation.length > (isLast ? CLOSING_TEXT_MAX_CHARS : TEXT_BETWEEN_QUESTIONS_MAX_CHARS)) {
    return null;
  }
  return {
    closingText,
    answers: unclear ? [] : answers,
    ...(explanation === "" ? {} : { explanation }),
    ...(unclear ? { unclearAnswers: true as const } : {}),
  };
}

function readHeaders(lines: ReadonlyArray<string>) {
  const headers: Header[] = [];
  const fenced = new Set<number>();
  let fence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const [, marker, info] = FENCE_LINE.exec(line) ?? [];
    if (fence !== undefined || marker !== undefined) fenced.add(index);
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && info?.trim() === "") fence = undefined;
      continue;
    }
    fence = marker;
    if (marker !== undefined) continue;
    const header = readHeader(line, index, headers.at(-1));
    if (header !== null) headers.push(header);
  }
  return { headers, fenced };
}

const mayHoldQuestions = (message: string) =>
  message.includes("**Just confirm") || message.includes("**Needs your call");

// Offsets come from the original text so `body` stays a prefix of it; matching ignores "\r".
const linesOf = (message: string) =>
  message.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

const EXAMPLE_LEAD_IN = /\b(?:lines?|format|example|buttons?)\b[^.?!]*:\s*$/i;

/** "End with this line:" introduces the format, not a question. */
const introducesExample = (lines: ReadonlyArray<string>, before: number) =>
  EXAMPLE_LEAD_IN.test(lines.slice(0, before).findLast((line) => line.trim() !== "") ?? "");

/** Every question a message asks, including those `parseClosingQuestions` gives no buttons. */
export function writtenQuestions(
  message: string,
): ReadonlyArray<Pick<ClosingQuestion, "label" | "text">> {
  const closing = parseClosingQuestions(message);
  if (closing !== null) return closing.questions;
  if (!mayHoldQuestions(message)) return [];
  const lines = linesOf(message);
  return readHeaders(lines).headers.filter(({ line }) => !introducesExample(lines, line));
}

/**
 * The questions an agent's message ends with, or null when they can't have answer buttons.
 */
export function parseClosingQuestions(message: string): ClosingQuestions | null {
  if (!mayHoldQuestions(message)) return null;

  const lines = linesOf(message);
  const { headers, fenced } = readHeaders(lines);
  const found: Array<ClosingQuestion & { readonly line: number }> = [];
  let closingText = "";
  for (let at = headers.length - 1; at >= 0; at -= 1) {
    const { label, line, number, text } = headers[at]!;
    const next = found[0];
    const read = readBlock(
      headers[at]!,
      lines.slice(line + 1, next?.line ?? lines.length),
      fenced,
      next === undefined,
    );
    if (read === null) break;
    const { closingText: textAfter, ...block } = read;
    if (next === undefined) closingText = textAfter;
    else if (number >= next.number) {
      // An earlier list with its own text stays in the message; two bare ones share a number.
      if (block.explanation !== undefined && next.number === 1) break;
      return null;
    }
    found.unshift({ number, line, label, text, ...block });
  }
  const first = found[0];
  if (first === undefined) return null;
  if (closingText !== "" && introducesExample(lines, first.line)) return null;

  const offset = message
    .split("\n")
    .slice(0, first.line)
    .reduce((sum, line) => sum + line.length + 1, 0);
  return {
    body: message.slice(0, offset).trimEnd(),
    questions: found.map(({ line: _line, ...question }) => question),
  };
}
