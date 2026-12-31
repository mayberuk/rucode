import type { CoordinatorStage, CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";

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

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

/**
 * The one thing to try. `how` covers everything its chat finished, so it can explain a second
 * feature; older work has no saved first step and gives only its opening sentence.
 */
export function stepToTry({
  firstStep,
  how,
}: {
  readonly firstStep?: string | null;
  readonly how: ReadyToTryItem["how"];
}): string | null {
  const [opening] = sentences.segment(how?.trim() ?? "");
  return firstStep?.trim() || opening?.segment.trim() || null;
}

/** The whole of an older report, when its opening sentence is not all of it. */
export function allSteps(item: Parameters<typeof stepToTry>[0]): string | null {
  const how = item.how?.trim() ?? "";
  return item.firstStep?.trim() || how === (stepToTry(item) ?? "") ? null : how;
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
