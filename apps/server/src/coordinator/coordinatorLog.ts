// The record RuCode keeps for a coordinator that starts with an empty session. Recorded facts only,
// no model summary, and callable at any time, not only at a handover.
import { clock, oneLine, truncate } from "./questionBlock.ts";
import type { AllowedRecord, LeftRunning } from "./coordinatorRecords.ts";

/** The dropped "to review" calls freed about 6 KB of the 8.4 KB handover message of 2026-12-30. */
const LOG_MAX_BYTES = 4500;
const LINE_MAX = 160;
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

const listed = (lines: ReadonlyArray<string>, maxBytes: number) => {
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (byteLength(`${text}\n${line}`) > maxBytes)
      return `${text}\n- and ${lines.length - index} more`;
    text += `\n${line}`;
  }
  return text;
};

/**
 * Empty when nothing is recorded. Running work takes what it needs; the other sections split the
 * rest, so that no long one leaves another empty.
 */
export function renderLog(log: CoordinatorLog) {
  const sections: ReadonlyArray<readonly [string, ReadonlyArray<string> | null]> = [
    ["Left running", log.running?.map(runningLines) ?? null],
    ["Promised, still open", log.promised.map((line) => truncate(oneLine(line), LINE_MAX))],
    [
      "Allowed by the grant",
      // Newest first, so each group's first entry is the last time it was allowed.
      log.allowed &&
        [...Map.groupBy(log.allowed, ({ what }) => what)].map(
          ([what, [newest]]) => `- ${clock(newest!.at)} ${oneLine(what)}`,
        ),
    ],
    [
      "Your last message to each open chat",
      log.answered?.map(
        ({ at, chat, text }) =>
          `- ${clock(at)} ${oneLine(chat)}: ${truncate(oneLine(text), LINE_MAX)}`,
      ) ?? null,
    ],
  ];
  const sizes = sections.map(([, lines]) => byteLength(lines?.join("\n") ?? ""));
  const shown: Array<string> = [];
  let left = LOG_MAX_BYTES;
  // Smallest first after running work, so that what a short section leaves unused goes to the long ones.
  const order = sections
    .map((_, index) => index)
    .toSorted((a, b) => (a === 0 || b === 0 ? a - b : sizes[a]! - sizes[b]!));
  for (const [position, index] of order.entries()) {
    const [title, lines] = sections[index]!;
    if (lines !== null && lines.length === 0) continue;
    const share = index === 0 ? left : Math.floor(left / (order.length - position));
    const text = lines === null ? `\n${title}: unknown` : `\n${title}:${listed(lines, share)}`;
    shown[index] = text;
    left = Math.max(0, left - byteLength(text));
  }
  const body = shown.join("");
  return body === "" ? "" : `${HEADING}${body}`;
}
