import type { CoordinatorStage, CoordinatorThreadRecord } from "@t3tools/contracts";

const HOUR_MS = 60 * 60_000;
/** A stale status line is not trouble while the chat itself was heard from this recently. */
const HEARD_RECENTLY_MS = HOUR_MS;
const FORGOTTEN_AFTER_MS = 7 * 24 * HOUR_MS;

/** Where a piece of open work is listed; null when nothing was heard for a week. */
export function workPlace(
  work: {
    readonly health?: CoordinatorThreadRecord["health"];
    readonly stage: CoordinatorStage | null;
    readonly heardAt: string;
  },
  now: number,
): "moving" | "still" | null {
  const quietFor = now - Date.parse(work.heardAt);
  if (quietFor > FORGOTTEN_AFTER_MS) return null;
  const stopped =
    work.stage === "paused" ||
    work.stage === "blocked" ||
    work.health === "paused" ||
    work.health === "failed";
  return stopped || (work.health === "stale" && quietFor > HEARD_RECENTLY_MS) ? "still" : "moving";
}

const LAUNCH_WORDS = /^(?:(?:[\p{L}]+\s+)?driver|coordinator|laptop)\s*:\s*/iu;
const PART_NOTE = /\s*\((?:[^()]*\bpart\b[^()]*|![\d]+)\)\s*$/iu;
const STEP_SUFFIX = /\s*:\s*(?:build|plan|prepare|brainstorm(?: and design)?)$/iu;
const VERSION_PREFIX = /^[\p{L}\d-]+ v?\d+(?:\.\d+)+\s*:\s*/u;

/** The work's name without the words that only say how it was launched. */
export function plainWorkName(title: string): string {
  const name = title
    .trim()
    .replace(LAUNCH_WORDS, "")
    .replace(VERSION_PREFIX, "")
    .replace(PART_NOTE, "")
    .replace(STEP_SUFFIX, "")
    .trim();
  const [first = "", ...rest] = Array.from(name || title.trim());
  return first.toLocaleUpperCase() + rest.join("");
}

const HOW_LENGTH = 84;

/** The first step of a report's instructions, or null when it says there is nothing to try. */
export function howToTry(how: string | null): string | null {
  const text = how?.trim() ?? "";
  if (text === "" || /^nothing to\b/i.test(text)) return null;
  const sentence = (/^.+?[.!?](?=\s|$)/su.exec(text)?.[0] ?? text).replace(/\.$/u, "");
  return sentence.length <= HOW_LENGTH ? sentence : (sentence.split(/[,;:]\s/u)[0] ?? sentence);
}
