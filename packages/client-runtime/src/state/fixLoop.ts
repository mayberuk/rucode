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
  readonly personPicked: string | null;
}

function findLoopQuestion(
  loop: DispatchFixLoop,
  questions: QuestionInboxState | null | undefined,
): QuestionInboxItem | null {
  const { asked } = loop;
  if (
    loop.state !== "asked" ||
    asked === null ||
    asked.decision === null ||
    questions?.status !== "ok" ||
    questions.asOf === null
  ) {
    return null;
  }

  const { dir, id } = asked.decision;
  const askedMs = Date.parse(asked.at);
  const readMs = Date.parse(questions.asOf);
  return (
    questions.questions.find(
      (item) =>
        item.decision?.dir === dir &&
        item.decision.id === id &&
        item.parkedAt === null &&
        Date.parse(questionReachedAt(item)) >= askedMs &&
        (item.pending === null ? asked.answer === null : Date.parse(item.pending.until) > readMs),
    ) ?? null
  );
}

export function fixLoopView(
  loop: DispatchFixLoop,
  _threadId: ThreadId,
  questions: QuestionInboxState | null | undefined,
): FixLoopView {
  const question = findLoopQuestion(loop, questions);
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
    personPicked: answer?.byPerson === true ? answer.choice : null,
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
