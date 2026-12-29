import type { ChiefWakeCause, ChiefWakeClass } from "@t3tools/contracts";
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
  if (writtenQuestions(text).length > 0) return true;

  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const [, marker, info] = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && info?.trim() === "") fence = undefined;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    const prose = line
      .replace(/(`+).*?\1/g, " ")
      .replace(/\b(?:https?:\/\/|www\.)[^\s<>)]*/gi, (url) => (url.endsWith("?") ? "?" : " "))
      .toLowerCase();
    if (prose.includes("?") || ASKING_PHRASES.some((phrase) => prose.includes(phrase))) return true;
  }
  return false;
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
