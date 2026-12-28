import { finishedByDay } from "@t3tools/client-runtime/state/chief/view";
import type { ChiefAnswerInput, ChiefCard, ChiefFinished, ChiefHandedOn } from "@t3tools/contracts";
import { matchAnswer } from "@t3tools/shared/chief/answerMatch";

/** Long enough that a line typed for one question cannot land on the one that just replaced it. */
export const SETTLE_MS = 500;

type Answer = ChiefAnswerInput["answer"];

export type SendDecision =
  | { readonly kind: "message" }
  | { readonly kind: "answer"; readonly answer: Answer }
  /** Send nothing and leave the text where it is. */
  | { readonly kind: "hold" };

/** The question on screen stays there while it is open, however urgent a newer one is. */
export function shownQuestion(
  current: ReadonlyArray<ChiefCard>,
  preferred: ReadonlyArray<string | null>,
): ChiefCard | null {
  for (const id of preferred) {
    const card = current.find((entry) => entry.id === id);
    if (card) return card;
  }
  return current[0] ?? null;
}

export function decideSend(input: {
  readonly question: { readonly card: ChiefCard; readonly shownForMs: number } | null;
  readonly line: string;
  readonly answering: boolean;
}): SendDecision {
  if (input.answering) return { kind: "hold" };
  if (input.question === null) return { kind: "message" };
  const { card, shownForMs } = input.question;
  const line = input.line.trim();
  const match = matchAnswer(card.options, line);
  if (match === null) return { kind: "message" };
  if (shownForMs < SETTLE_MS) return { kind: "hold" };
  // A bare number would read as the answer later on, so the option's own label stands in for it.
  const text = /^\d+[.!]*$/.test(line) ? null : line;
  return {
    kind: "answer",
    answer:
      match.kind === "option"
        ? { kind: "option", optionKey: match.key, text }
        : { kind: "you-decide", optionKey: null, text },
  };
}

/** False when the card had already been overtaken, or answered another way somewhere else. */
export function answerTaken(card: ChiefCard, sent: Answer): boolean {
  const { answer } = card;
  return (
    answer !== null &&
    answer.by === "person" &&
    answer.kind === sent.kind &&
    answer.optionKey === sent.optionKey
  );
}

export interface TimelineMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly runId: string | null;
  readonly at: string;
}

export type TimelinePart =
  | {
      readonly kind: "handed-on";
      readonly key: string;
      readonly threads: ChiefHandedOn["threads"];
    }
  | { readonly kind: "answered"; readonly key: string; readonly card: ChiefCard }
  | {
      readonly kind: "finished";
      readonly key: string;
      readonly since: string;
      readonly days: ReturnType<typeof finishedByDay>;
    };

/** Which parts go under which message. Several under one message are in the order they happened. */
export function placeTimelineParts(input: {
  readonly messages: ReadonlyArray<TimelineMessage>;
  readonly handedOn: ReadonlyArray<ChiefHandedOn>;
  readonly cards: ReadonlyArray<ChiefCard>;
  readonly finished: ReadonlyArray<ChiefFinished>;
  /** When the person last read this chat, or null when they never have. */
  readonly since: string | null;
  readonly timeZone: string;
  readonly hasMoreHistory: boolean;
}): ReadonlyMap<string, ReadonlyArray<TimelinePart>> {
  const lastReplyOfRun = new Map<string, string>();
  for (const message of input.messages) {
    if (message.role === "assistant" && message.runId !== null) {
      lastReplyOfRun.set(message.runId, message.id);
    }
  }
  // Earlier replies of a run fold away, and would take what is under them along.
  const anchors = input.messages.filter(
    (message) =>
      message.role === "user" ||
      message.runId === null ||
      lastReplyOfRun.get(message.runId) === message.id,
  );
  const placed = new Map<string, Array<{ part: TimelinePart; atMs: number }>>();
  const put = (anchorId: string, atMs: number, part: TimelinePart) => {
    const parts = placed.get(anchorId);
    if (parts) parts.push({ part, atMs });
    else placed.set(anchorId, [{ part, atMs }]);
  };
  const putAt = (at: string, part: TimelinePart) => {
    const atMs = Date.parse(at);
    const before = anchors.findLast((anchor) => Date.parse(anchor.at) <= atMs);
    const anchor = before ?? (input.hasMoreHistory ? undefined : anchors[0]);
    if (anchor) put(anchor.id, atMs, part);
  };

  const handedOn = new Map<string, Map<string, ChiefHandedOn["threads"][number]>>();
  for (const { messageId, threads } of input.handedOn) {
    const byKey = handedOn.get(messageId) ?? new Map();
    for (const thread of threads) byKey.set(`${thread.environmentId}:${thread.threadId}`, thread);
    handedOn.set(messageId, byKey);
  }
  for (const [messageId, threads] of handedOn) {
    const message = anchors.find((anchor) => anchor.id === messageId);
    if (!message) continue;
    const reply = message.runId === null ? undefined : lastReplyOfRun.get(message.runId);
    put(reply ?? message.id, -Infinity, {
      kind: "handed-on",
      key: `handed-on:${messageId}`,
      threads: [...threads.values()],
    });
  }

  for (const card of input.cards) {
    if (card.answer === null || (card.status !== "answered" && card.status !== "acted")) continue;
    putAt(card.answer.at, { kind: "answered", key: `answered:${card.id}`, card });
  }

  const { since } = input;
  if (since !== null) {
    const sinceMs = Date.parse(since);
    const finished = input.finished.filter((item) => Date.parse(item.at) > sinceMs);
    if (finished.length > 0) {
      const days = finishedByDay({ finished, timeZone: input.timeZone });
      putAt(since, { kind: "finished", key: "finished", since, days });
    }
  }

  return new Map(
    Array.from(placed, ([anchorId, parts]) => [
      anchorId,
      parts.toSorted((a, b) => (a.atMs === b.atMs ? 0 : a.atMs - b.atMs)).map(({ part }) => part),
    ]),
  );
}
