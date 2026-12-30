// The record RuCode keeps for a coordinator that starts with an empty session. Recorded facts only,
// no model summary, and callable at any time, not only at a handover.
import { clock, oneLine, truncate } from "./questionBlock.ts";
import type { AllowedRecord, LeftRunning } from "./coordinatorRecords.ts";

/** The dropped "to review" calls freed about 6 KB of the 8.4 KB handover message of 2026-12-30. */
const LOG_MAX_BYTES = 4500;
const SENT_MAX = 160;
const COMMAND_MAX = 900;

export interface CoordinatorLog {
  /** Null where the record could not be read, which is not the same as nothing. */
  readonly running: ReadonlyArray<LeftRunning> | null;
  readonly promised: ReadonlyArray<string>;
  readonly allowed: ReadonlyArray<AllowedRecord> | null;
  readonly answered: ReadonlyArray<{
    readonly at: string;
    readonly chat: string;
    readonly text: string;
  }> | null;
}

// A command is read back to run it again, so only the secret goes and the rest stays exact.
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|COOKIE|CREDENTIAL|_PAT|_KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    "$1=…",
  ],
  [
    /(--?(?:token|password|passwd|secret|api-?key|cookie|auth)(?:=|\s+))("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    "$1…",
  ],
  [/((?:authorization|x-api-key|x-auth-token|private-token|cookie)\s*:\s*)[^"'\n]+/gi, "$1…"],
  [/(\bbearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1…"],
  [/(\s(?:-u|--user)\s+[^\s:'"]+:)[^\s'"]+/g, "$1…"],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1…@"],
  [/([?&](?:token|key|secret|sig|signature|password|access_token|api_key)=)[^&\s'"]+/gi, "$1…"],
  [/(echo\s+(?:-n\s+)?)("[^"]*"|'[^']*'|\S+)(\s*\|\s*sudo\s+-S)/g, "$1…$3"],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[abprs]-|AKIA|AIza)[A-Za-z0-9_-]{8,}/g, "…"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "…"],
];

export const withoutSecrets = (command: string) =>
  SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), command);

function runningLines({ kind, label, command }: LeftRunning) {
  const head = `- ${kind}: ${oneLine(label)}`;
  if (command === undefined) return head;
  const text = command.text === null ? null : withoutSecrets(command.text);
  const folder = text === null ? null : /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(text)?.[1];
  const limit =
    text === null ? null : /\btimeout\s+(?:-\S+\s+)*(\d+(?:\.\d+)?[smhd]?)\b/.exec(text)?.[1];
  return [
    head,
    `\tCommand: ${text === null ? "unknown" : truncate(text.trim().split("\n").join("\n\t\t"), COMMAND_MAX)}`,
    `\tFolder: ${folder ?? "unknown"}`,
    `\tTime limit: ${limit === undefined || limit === null ? "unknown" : /\d$/.test(limit) ? `${limit} s` : limit}`,
    `\tOutput: ${command.outputFile ?? "unknown"}`,
  ].join("\n");
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

const HEADING = "## RuCode's record of the last 24 hours";

export const UNREADABLE_LOG = `${HEADING}\nunknown: it could not be read`;

/**
 * Empty when nothing is recorded. The most urgent part comes first, so the cap drops the oldest
 * answers before a running job.
 */
export function renderLog(log: CoordinatorLog) {
  const sections: ReadonlyArray<readonly [string, ReadonlyArray<string> | null]> = [
    ["Left running", log.running?.map(runningLines) ?? null],
    ["Promised, still open", log.promised],
    [
      "Allowed by the grant",
      log.allowed?.map(({ at, what }) => `- ${clock(at)} ${oneLine(what)}`) ?? null,
    ],
    [
      "Your last message to each open chat",
      log.answered?.map(
        ({ at, chat, text }) =>
          `- ${clock(at)} ${oneLine(chat)}: ${truncate(oneLine(text), SENT_MAX)}`,
      ) ?? null,
    ],
  ];
  let text = HEADING;
  for (const [title, lines] of sections) {
    if (lines === null) {
      text += `\n${title}: unknown`;
      continue;
    }
    if (lines.length === 0) continue;
    text += `\n${title}:`;
    for (const [index, line] of lines.entries()) {
      if (byteLength(`${text}\n${line}`) > LOG_MAX_BYTES) {
        text += `\n- and ${lines.length - index} more`;
        break;
      }
      text += `\n${line}`;
    }
  }
  return text === HEADING ? "" : text;
}
