// More words may follow a status only as its detail, so "(Draft mode) Fix toggle" keeps its subject.
const LEADING_STATUS =
  /^\((?:abandoned|blocked|building|cancell?ed|closed|completed?|done|draft|failed|finished|held|idle|in progress|in review|landed|merged|needs you|on hold|parked|paused|pending|planning|queued|ready|reviewing|running|settled|shipped|stopped|superseded|testing|waiting|wip|working)(?:\s*[,;:#—–][^()]*|\s+-[^()]*|\s+(?:after|as|at|by|for|in|into|on|since|to|until|with|pr|\d)\b[^()]*)?\)\s+/i;
const FAMILY =
  "(?:opus|sonnet|haiku|fable|claude|gpt|codex|sol|astra|luna|terra|gemini|argon|carbon|neon)";
const ROLES = "(?:driver|planner|executor|reviewer|coordinator)";
const QUALIFIER =
  "(?:effort|fast|flash|high|latest|lite|low|max|medium|mini|nano|preview|pro|thinking|turbo|ultra|xhigh)";
// Only names, versions and settings may follow, so "(Carbon footprint)" and "(Solo)" stay.
const MODEL = new RegExp(
  `\\s*\\(${FAMILY}(?:\\d[\\w.]*)?(?:[\\s,@/+&-]+(?:${FAMILY}(?:\\d[\\w.]*)?|v?\\d[\\w.]*|${QUALIFIER}|${ROLES}))*\\s*\\)$`,
  "i",
);
const ROLE = new RegExp(`\\s+[\\u2014-]\\s+${ROLES}$`, "i");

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
