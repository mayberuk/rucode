const LEADING_STATUS = /^\([^()]*\)\s+/;
// The lookahead keeps "Solo" from reading as "Sol" while still matching "GPT5".
const TRAILING_MODEL =
  /\s*\((?:Opus|Sonnet|Haiku|Fable|Claude|GPT|Codex|Sol|Astra|Luna|Gemini|Neon)(?![a-z])[^()]*\)$/i;
const TRAILING_ROLE = /\s+[—-]\s+(?:driver|planner|executor|reviewer|coordinator)$/i;

/** Drops the status, model and role that agents decorate titles with, unless nothing is left. */
export function cleanAgentTitle(title: string): string {
  const cleaned = title
    .replace(LEADING_STATUS, "")
    .replace(TRAILING_MODEL, "")
    .replace(TRAILING_ROLE, "")
    .trim();
  return cleaned === "" ? title : cleaned;
}
