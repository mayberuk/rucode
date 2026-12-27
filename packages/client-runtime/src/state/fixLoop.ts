import {
  questionReachedAt,
  type DispatchFixLoop,
  type DispatchFixTry,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ThreadId,
} from "@t3tools/contracts";

export type FixLoopMoment = DispatchFixLoop["state"] | "needs-you" | "gate-failed";

export interface FixLoopView {
  readonly moment: FixLoopMoment;
  readonly loop: DispatchFixLoop;
  readonly triesUsed: number;
  readonly question: QuestionInboxItem | null;
  /** The person's list was read and the question is not in it, so they do not hold it. */
  readonly withAgent: boolean;
  readonly personPicked: string | null;
}

/** dp cuts a fault at 200 bytes, less when that splits a letter, and leaves no mark. */
const CUT_FAULT_MIN_BYTES = 197;
const byteLength = (text: string) => new TextEncoder().encode(text).length;

/**
 * dispatch sends a fault as "title: sentence". This gives the sentence, up to the last whole one
 * where it was cut, and the title when no whole sentence is there.
 */
export function faultSentence(text: string): string {
  const wasCut = byteLength(text) >= CUT_FAULT_MIN_BYTES;
  // A title can hold a colon too, and what follows that one is seldom a capital.
  const [, title, body] =
    /^((?:`[^`]*`|[^`])*?): +(\p{Lu}.*)$/su.exec(text) ??
    /^((?:`[^`]*`|[^`])*?): +(\S.*)$/s.exec(text) ??
    [];
  const words = body ?? text;
  const whole = wasCut
    ? /^.*[.!?](?=\s+[^\p{Ll}\s])/su.exec(words)?.[0]
    : /[.!?]$/.test(words.trimEnd())
      ? words
      : undefined;
  if (whole !== undefined && (body === undefined || !/^\p{Ll}+\s/u.test(whole))) return whole;
  if (!wasCut) return text;
  return title ?? `${text.trimEnd().replace(/…$/, "")}…`;
}

function findLoopQuestion(
  { state, asked }: DispatchFixLoop,
  questions: QuestionInboxState | null | undefined,
): QuestionInboxItem | null {
  if (
    state !== "asked" ||
    asked === null ||
    asked.decision === null ||
    asked.answer !== null ||
    questions?.status !== "ok" ||
    questions.asOf === null
  ) {
    return null;
  }

  const { dir, id } = asked.decision;
  const askedMs = Date.parse(asked.at);
  // A question past its deadline moves to `parked` and can still be answered.
  return (
    [...questions.questions, ...questions.parked].find(
      (item) =>
        item.decision?.dir === dir &&
        item.decision.id === id &&
        Date.parse(questionReachedAt(item)) >= askedMs,
    ) ?? null
  );
}

/** The label of an answer given in the app that dispatch has not taken up yet. */
const givenLabel = ({ pending, progress }: QuestionInboxItem) =>
  pending?.label ?? (progress?.status === "recording" ? progress.label : null);

export function fixLoopView(
  loop: DispatchFixLoop,
  _threadId: ThreadId,
  questions: QuestionInboxState | null | undefined,
): FixLoopView {
  const found = findLoopQuestion(loop, questions);
  const given = found === null ? null : givenLabel(found);
  const question = given === null ? found : null;
  const answer = loop.asked?.answer;
  return {
    moment:
      question !== null
        ? "needs-you"
        : loop.state === "fixed" && loop.gateFailedAt !== null
          ? "gate-failed"
          : loop.state,
    loop,
    triesUsed: Math.max(
      0,
      ...loop.faults.flatMap((fault) => fault.tries.map((entry) => entry.number)),
    ),
    question,
    withAgent:
      loop.state === "asked" &&
      found === null &&
      loop.asked?.decision != null &&
      questions?.status === "ok" &&
      questions.asOf !== null,
    personPicked:
      answer?.byPerson === true
        ? answer.choice
        : (found?.options.find(({ label }) => label === given)?.key ?? null),
  };
}

function elapsedMinutes(startedAt: string, endedAt: string | null, nowMs: number): number {
  const elapsedMs = (endedAt === null ? nowMs : Date.parse(endedAt)) - Date.parse(startedAt);
  return Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 60_000)) : 0;
}

export function fixTryMinutes(entry: DispatchFixTry, nowMs: number): number {
  return elapsedMinutes(entry.startedAt, entry.endedAt, nowMs);
}

export function fixLoopMinutes(loop: DispatchFixLoop, nowMs: number): number {
  return elapsedMinutes(loop.startedAt, loop.endedAt, nowMs);
}
