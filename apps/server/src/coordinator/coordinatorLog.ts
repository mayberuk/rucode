// The record RuCode keeps for a coordinator that starts with an empty session. Recorded facts only,
// no model summary, and callable at any time, not only at a handover.
import { dayTime, oneLine, truncate } from "./questionBlock.ts";
import type { AllowedRecord, LeftRunning } from "./coordinatorRecords.ts";

/** The dropped "to review" calls freed about 6 KB of the 8.4 KB handover message of 2026-12-30. */
const LOG_MAX_BYTES = 4500;
/** What the cut sections still share when running work and promises fill the rest. */
const CUT_SECTIONS_MIN_BYTES = 1500;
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
    /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASS(?![A-Za-z])|PASSWORD|PASSWD|_PWD|API_?KEY|COOKIE|CREDENTIAL|_PAT|_KEY|JWT)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    "$1=…",
  ],
  [
    /(--?(?:token|password|passwd|secret|api-?key|cookie|auth)(?:=|\s+))("[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    "$1…",
  ],
  [/((?:authorization|cookie|[A-Za-z0-9-]+-(?:token|key|secret|auth))\s*:\s*)[^"'\n]+/gi, "$1…"],
  [/(\bbearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1…"],
  [/(\s(?:-u\s*|--user(?:=|\s+))["']?[^\s:'"=]+:)[^\s'"]+/g, "$1…"],
  [/(\blogin\s[^\n|;&]*?-p\s+)("[^"]*"|'[^']*'|[^\s;&|]+)/g, "$1…"],
  [/(\b(?:mysql|mariadb|mysqldump)\b[^\n|;&]*?\s-p)[^\s'"]+/g, "$1…"],
  [/((?:-S|--password-stdin)\b[^\n|;&]*?<<<\s*)("[^"]*"|'[^']*'|\S+)/g, "$1…"],
  [/((?:echo|printf)\s)[^|\n]*(\|[^|\n]*--password-stdin)/g, "$1… $2"],
  [/(hooks\.slack\.com\/services\/)[^\s'"]+/g, "$1…"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*-----|$)/g, "…"],
  // Prose says "a token: the one in the file", so only a value shaped like a secret goes.
  [
    /\b((?:password|passwd|token|secret|api[_-]?key)\s*:\s*)(?=[^\s"',;]*[\d_$!@#%^&*+=/-])[^\s"',;]{6,}/gi,
    "$1…",
  ],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1…@"],
  [/([?&](?:token|key|secret|sig|signature|password|access_token|api_key)=)[^&\s'"]+/gi, "$1…"],
  [/((?:echo|printf)\s)[^|\n]*(\|\s*sudo\s+(?:-\S+\s+)*-S)/g, "$1… $2"],
  [/(sshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/g, "$1…"],
  [
    /(["'][A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|credential|cookie|authorization)[A-Za-z0-9_-]*["']\s*:\s*)("(?:[^"\\]|\\.)*"|'[^']*')/gi,
    '$1"…"',
  ],
  [
    /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|sk_live_|sk_test_|rk_live_|whsec_|npm_|xox[abprs]-|AKIA|AIza)[A-Za-z0-9_-]{8,}/g,
    "…",
  ],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "…"],
];

const withoutSecrets = (command: string) =>
  SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), command);

// Only where the shell would run it: `--timeout 60000` is some program's own flag.
const TIME_LIMIT =
  /(?:^|[;&|(\n]\s*|(?:\bexec|\bnohup|\bthen|\bdo|--|\b[A-Za-z_]\w*=\S*)\s+)timeout\s+(?:(?:-k|-s|--kill-after|--signal)(?:=|\s+)\S+\s+|-\S+\s+)*(\d+(?:\.\d+)?[smhd]?)(?=\s)/;

// Secrets go before the cut, which could otherwise leave half of one that no pattern matches.
const short = (text: string) => truncate(oneLine(withoutSecrets(text)), LINE_MAX);

function runningLines({ kind, label, command }: LeftRunning) {
  const head = `- ${kind}: ${short(label)}`;
  if (command === undefined) return head;
  const text = command.text === null ? null : withoutSecrets(command.text);
  const folder = text === null ? null : /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(text)?.[1];
  const limit = text === null ? null : TIME_LIMIT.exec(text)?.[1];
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
  let omitted = 0;
  for (const line of lines) {
    if (byteLength(`${text}\n${line}`) > maxBytes) omitted++;
    else text += `\n${line}`;
  }
  return omitted === 0 ? text : `${text}\n- and ${omitted} more`;
};

/**
 * Empty when nothing is recorded. Running work and promises are never cut; the other sections split
 * what they leave, so that no long one leaves another empty.
 */
export function renderLog(log: CoordinatorLog) {
  const sections: ReadonlyArray<readonly [string, ReadonlyArray<string> | null]> = [
    ["Left running", log.running?.map(runningLines) ?? null],
    ["Promised, still open", log.promised.map(short)],
    [
      "Allowed by the grant",
      // Newest first, so each group's first entry is the last time it was allowed.
      log.allowed &&
        [...Map.groupBy(log.allowed, ({ what }) => what)].map(
          ([what, [newest]]) => `- ${dayTime(newest!.at)} ${short(what)}`,
        ),
    ],
    [
      "Your last message to each open chat",
      log.answered?.map(
        ({ at, chat, text }) => `- ${dayTime(at)} ${short(chat)}: ${short(text)}`,
      ) ?? null,
    ],
  ];
  const sizes = sections.map(([, lines]) => byteLength(lines?.join("\n") ?? ""));
  const shown: Array<string> = [];
  let left = LOG_MAX_BYTES;
  // Smallest first after the uncut two, so that what a short section leaves unused goes to the long ones.
  const uncut = 2;
  const order = sections
    .map((_, index) => index)
    .toSorted((a, b) => (a < uncut || b < uncut ? a - b : sizes[a]! - sizes[b]!));
  for (const [position, index] of order.entries()) {
    if (position === uncut) left = Math.max(left, CUT_SECTIONS_MIN_BYTES);
    const [title, lines] = sections[index]!;
    if (lines !== null && lines.length === 0) continue;
    const share =
      index < uncut ? Number.POSITIVE_INFINITY : Math.floor(left / (order.length - position));
    const text = lines === null ? `\n${title}: unknown` : `\n${title}:${listed(lines, share)}`;
    shown[index] = text;
    left = Math.max(0, left - byteLength(text));
  }
  const body = shown.join("");
  return body === "" ? "" : `${HEADING}${body}`;
}
