const LEADING_STATUS = /^\([^()]*\)\s+/;
// The lookahead keeps "Solo" from reading as "Sol" while still matching "GPT5".
const MODEL =
  /\s*\((?:Opus|Sonnet|Haiku|Fable|Claude|GPT|Codex|Sol|Astra|Luna|Terra|Gemini|Argon|Carbon|Neon)(?![a-z])[^()]*\)$/i;
const ROLE = /\s+[—-]\s+(?:driver|planner|executor|reviewer|coordinator)$/i;

/** Drops the status, model and role that agents decorate titles with, unless nothing is left. */
export function cleanAgentTitle(title: string): string {
  const undecorated = title.replace(LEADING_STATUS, "").replace(MODEL, "");
  const withoutRole = undecorated.replace(ROLE, "");
  // A model can also stand before the role.
  const cleaned = (
    withoutRole === undecorated ? undecorated : withoutRole.replace(MODEL, "")
  ).trim();
  return cleaned === "" ? title : cleaned;
}
