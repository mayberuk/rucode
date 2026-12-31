import type { AgentReport, ChiefMailDetail } from "@t3tools/contracts/chief";

import { expandAssistantCitationsForProvider } from "../assistantCitations.ts";

export type MailDetail = Pick<ChiefMailDetail, "title"> &
  Partial<Pick<ChiefMailDetail, "id" | "size" | "text">>;

type MailReport = Omit<AgentReport, "details"> & {
  readonly details?: ReadonlyArray<MailDetail> | undefined;
};

export interface Mail {
  readonly chat: string;
  readonly environment: string;
  readonly threadId: string;
  /** Null for a chat on Chief's own server. */
  readonly environmentId: string | null;
  /** To the minute, as `2026-12-30T09:15Z`. */
  readonly at: string;
  readonly stopped: boolean;
  readonly personWaits: boolean;
  readonly report: Omit<MailReport, "details"> | null;
  readonly text: string;
  readonly details: ReadonlyArray<MailDetail>;
}

const KINDS = { question: "Question", result: "Result", note: "Note" } as const;
const SINCE_STOPPED = " (this chat has since stopped)";
const PERSON_WAITS = " (the person is waiting for this)";
/** Batches from before messages had fields lack the second part, so their text is shown as it is. */
const HEADING = /^(\d+) messages from other chats(, most urgent first)?:\n/;
const HEADER =
  /^From (.+) \(([^()]*)\) · thread ("(?:[^"\\]|\\.)*"|\S+)(?: on linked environment ("(?:[^"\\]|\\.)*"))? · sent (\d{4}-\d\d-\d\dT\d\d:\d\dZ)((?: \([a-z ]+\))*)$/;
const HEADLINE = /^(Question|Result|Note): (.+)$/;
const FIELD = /^(About|Stopped|Options|Own pick|Answer by|Without an answer|Spent): (.+)$/;
const DETAIL =
  /^Detail · (.+?)(?: · ([\d,]+) characters · open with chief_open_details: ([\w-]+))?$/;
/**
 * A sender's own line in these shapes would read as another chat's message or a detail. A turn's
 * context turns every control character and line separator but \n into a space, so they count as one,
 * but only from the start of a \n line: a long line would be scanned again from each of them.
 */
const RESERVED =
  /^(?=From .+ · thread |Detail · )|(?<![^\n])(?=From(?!\n)[\s\p{Cc}][^\n]+(?!\n)[\s\p{Cc}]·(?!\n)[\s\p{Cc}]thread(?!\n)[\s\p{Cc}]|Detail(?!\n)[\s\p{Cc}]·(?!\n)[\s\p{Cc}])/gmu;

/** The text as Chief reads it: a provider gets a quoted reply written out, comment and all. */
function writtenOut(text: string): string {
  const expanded = expandAssistantCitationsForProvider(text);
  return expanded === text ? text : writtenOut(expanded);
}

const oneLine = (text: string) => writtenOut(text).trim().replace(/\s+/g, " ");

function quoteReserved(text: string): string {
  const quoted = text.replace(RESERVED, "> ");
  const written = writtenOut(quoted);
  return written.search(RESERVED) === -1 ? quoted : quoteReserved(written);
}

/** Options are quoted when one could be read as two, or as quoted already. */
function renderOptions(options: ReadonlyArray<string>): string {
  const lines = options.map(oneLine);
  return (
    lines.some((line) => line.includes("|") || line.startsWith('"'))
      ? lines.map((line) => JSON.stringify(line))
      : lines
  ).join(" | ");
}

const parseOptions = (line: string): ReadonlyArray<string> =>
  line.startsWith('"')
    ? (line.match(/"(?:[^"\\]|\\.)*"/g) ?? [line]).map(unquote)
    : line.split(" | ");

const dollars = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

function renderHead(report: MailReport) {
  const { kind, headline, about, stopped, options, pick, answerBy, withoutAnswer, spentUsd } =
    report;
  const fields = [
    ["About", about],
    ["Stopped", stopped],
    ["Options", options && renderOptions(options)],
    ["Own pick", pick],
    ["Answer by", answerBy],
    ["Without an answer", withoutAnswer],
    ["Spent", spentUsd === undefined ? undefined : dollars(spentUsd)],
  ] as const;
  return [
    `${KINDS[kind]}: ${oneLine(headline)}`,
    ...fields.flatMap(([label, value]) =>
      value === undefined ? [] : [`${label}: ${oneLine(value)}`],
    ),
  ].join("\n");
}

function renderDetail({ id, title, size, text }: MailDetail) {
  const heading = `Detail · ${oneLine(title).replaceAll(" · ", " - ")}`;
  return text === undefined
    ? `${heading} · ${(size ?? 0).toLocaleString("en-US")} characters · open with chief_open_details: ${id}`
    : `${heading}\n${quoteReserved(text)}`;
}

const around = (report: MailReport | null, details: ReadonlyArray<MailDetail>) => ({
  before: report === null ? "" : `${renderHead(report)}\n\n`,
  after: details.map((detail) => `\n\n${renderDetail(detail)}`).join(""),
});

/** One message with its fields and details written into the text, for a reader who gets only text. */
export function renderReport(
  report: MailReport | null,
  text: string,
  details: ReadonlyArray<MailDetail> = report?.details ?? [],
): string {
  const { before, after } = around(report, details);
  // The empty line keeps a first line such as "Result: done" from reading as a report's.
  const apart = report === null && HEADLINE.test(text.split("\n", 1)[0]!) ? "\n" : "";
  return before + apart + quoteReserved(text) + after;
}

/** The text a report was written around, or the message itself when the report is not in it. */
export function textWithoutReport(report: MailReport, message: string): string {
  const { before, after: details } = around(report, report.details ?? []);
  // A message is trimmed on its way to another server.
  const after = details.trimEnd();
  const sent = message.trimEnd();
  return sent.length >= before.length + after.length &&
    sent.startsWith(before) &&
    sent.endsWith(after)
    ? sent.slice(before.length, sent.length - after.length)
    : message;
}

export function renderMail(mail: Mail): string {
  const environment = oneLine(mail.environment.replace(/[()]/g, " "));
  const thread =
    mail.environmentId === null
      ? mail.threadId
      : `${JSON.stringify(mail.threadId)} on linked environment ${JSON.stringify(mail.environmentId)}`;
  return (
    `From ${oneLine(mail.chat)} (${environment}) · thread ${thread} · sent ${mail.at}` +
    (mail.stopped ? SINCE_STOPPED : "") +
    (mail.personWaits ? PERSON_WAITS : "") +
    `\n${renderReport(mail.report, mail.text, mail.details)}`
  );
}

export const renderMails = (entries: ReadonlyArray<string>) =>
  `${entries.length} messages from other chats, most urgent first:\n${entries.join("\n\n")}`;

function parseBody(lines: ReadonlyArray<string>): Pick<Mail, "report" | "text" | "details"> {
  const headline = HEADLINE.exec(lines[0] ?? "");
  let start = lines[0] === "" ? 1 : 0;
  let report: Mail["report"] = null;
  if (headline) {
    const fields: Record<string, string> = {};
    for (start = 1; start < lines.length; start++) {
      const field = FIELD.exec(lines[start]!);
      if (!field) break;
      fields[field[1]!] = field[2]!;
    }
    const kind = headline[1]!.toLowerCase() as AgentReport["kind"];
    const spentUsd = Number(fields["Spent"]?.slice(1));
    report = {
      kind,
      headline: headline[2]!,
      ...(fields["About"] === undefined ? {} : { about: fields["About"] }),
      ...(fields["Stopped"] === undefined ? {} : { stopped: fields["Stopped"] }),
      ...(fields["Options"] === undefined ? {} : { options: parseOptions(fields["Options"]) }),
      ...(fields["Own pick"] === undefined ? {} : { pick: fields["Own pick"] }),
      ...(fields["Answer by"] === undefined ? {} : { answerBy: fields["Answer by"] }),
      ...(fields["Without an answer"] === undefined
        ? {}
        : { withoutAnswer: fields["Without an answer"] }),
      ...(Number.isNaN(spentUsd) ? {} : { spentUsd }),
    };
    if (lines[start] === "") start++;
  }
  const headings: Array<{ readonly at: number; readonly match: RegExpExecArray }> = [];
  for (let at = start; at < lines.length; at++) {
    const match = DETAIL.exec(lines[at]!);
    if (match) headings.push({ at, match });
  }
  const between = (from: number, to: number | undefined) =>
    // The blank line before the next detail belongs to the layout, not to the text.
    lines.slice(from, to === undefined ? undefined : Math.max(from, to - 1)).join("\n");
  return {
    report,
    text: between(start, headings[0]?.at),
    details: headings.map(({ at, match }, index) => {
      const [, title, size, id] = match;
      return id === undefined
        ? { title: title!, text: between(at + 1, headings[index + 1]?.at) }
        : { title: title!, id, size: Number(size!.replaceAll(",", "")) };
    }),
  };
}

const unquote = (value: string) => {
  if (!value.startsWith('"')) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value;
  }
};

/** Null when the text is not in this format. */
export function parseMails(source: string): ReadonlyArray<Mail> | null {
  const heading = HEADING.exec(source);
  if (!heading) return null;
  const [opening, count, structured] = heading;
  const lines = source.slice(opening.length).split("\n");
  const headers: Array<{ readonly at: number; readonly match: RegExpExecArray }> = [];
  for (const [at, line] of lines.entries()) {
    const match = at === 0 || lines[at - 1] === "" ? HEADER.exec(line) : null;
    if (match) headers.push({ at, match });
  }
  if (headers[0]?.at !== 0 || headers.length !== Number(count)) return null;
  return headers.map(({ at, match }, index) => {
    const [, chat, environment, threadId, environmentId, sent, flags] = match;
    const next = headers[index + 1]?.at;
    const body = lines.slice(at + 1, next === undefined ? undefined : next - 1);
    return {
      chat: chat!,
      environment: environment!,
      threadId: unquote(threadId!),
      environmentId: environmentId === undefined ? null : unquote(environmentId),
      at: sent!,
      stopped: flags!.includes(SINCE_STOPPED),
      personWaits: flags!.includes(PERSON_WAITS),
      ...(structured === undefined
        ? { report: null, text: body.join("\n"), details: [] }
        : parseBody(body)),
    };
  });
}
