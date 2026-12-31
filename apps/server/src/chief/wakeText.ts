import type { ChiefWakeCause, ChiefWakeClass } from "@t3tools/contracts/chief";
import { writtenQuestions } from "@t3tools/shared/closingQuestions";

export interface ChiefTextFacts {
  readonly cause: ChiefWakeCause;
  readonly failed: boolean;
  readonly text: string;
  readonly cardRaised: boolean;
  readonly readyToTry: boolean;
  readonly dueReminder: boolean;
  readonly noticeShown: boolean;
}

const ASKING_PHRASES = [
  "need your",
  "tell me",
  "let me know",
  "your call",
  "waiting for you",
  "please confirm",
  "please approve",
  "please choose",
];

export function textAsks(text: string): boolean {
  if (text.includes("?") || writtenQuestions(text).length > 0) return true;
  const lower = text.toLowerCase();
  return ASKING_PHRASES.some((phrase) => lower.includes(phrase));
}

export function classifyChiefText(input: ChiefTextFacts): ChiefWakeClass {
  if (input.cause === "person") return "answer";
  if (input.failed) return "failed";
  if (input.cardRaised || textAsks(input.text)) return "question";
  if (input.readyToTry) return "ready-to-try";
  if (input.dueReminder && input.text.trim()) return "due-reminder";
  if (input.noticeShown) return "short-notice";
  return "muted";
}
