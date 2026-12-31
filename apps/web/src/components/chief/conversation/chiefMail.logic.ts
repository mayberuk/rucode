import { isChiefMailId } from "@t3tools/contracts/chief";
import { type Mail, parseMails } from "@t3tools/shared/chief/mail";

import { markdownPlainText } from "~/components/chat/timelineMinimapItems";
import type { TimelineRowSharedState } from "~/components/chat/timelineRowContext";

import type { MailReader } from "./MailLines";

const HEADLINE_CHARS = 200;
const SHOWN_CHARS = 2_000;

/** The start of a text, ending on a whole word where one ends nearby. */
function startOf(text: string, chars: number): string {
  const head = text.slice(0, chars);
  const space = head.search(/\s\S*$/);
  return `${(space > chars / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

export const mailReader = (
  timeline: Pick<
    TimelineRowSharedState,
    "activeThreadEnvironmentId" | "timestampFormat" | "onOpenThread" | "turnItemSource"
  >,
  found: boolean,
): MailReader => ({
  environmentId: timeline.activeThreadEnvironmentId,
  timestampFormat: timeline.timestampFormat,
  // A read-only timeline has a source of its own, because it cannot reach the environment.
  onOpenThread: timeline.turnItemSource === undefined ? timeline.onOpenThread : null,
  found,
});

/** What other chats wrote in a message the server delivered to Chief, or null for any other text. */
export function chiefMails(message: {
  readonly id: string;
  readonly text: string;
}): ReadonlyArray<Mail> | null {
  return isChiefMailId(message.id) ? parseMails(message.text) : null;
}

/** A message without a headline lends its first line, unless a link would lose its address there. */
export function mailHeadline({ report, text }: Pick<Mail, "report" | "text">): {
  readonly headline: string;
  readonly body: string;
} {
  if (report) return { headline: report.headline, body: text };
  const trimmed = text.trim();
  const end = trimmed.indexOf("\n");
  const first = end === -1 ? trimmed : trimmed.slice(0, end);
  const headline = markdownPlainText(first);
  if (headline !== "" && first.length <= HEADLINE_CHARS && !/\]\(|:\/\//.test(first)) {
    return { headline, body: end === -1 ? "" : trimmed.slice(end).trim() };
  }
  const start = markdownPlainText(trimmed.slice(0, 1_000));
  return {
    headline: start.length > HEADLINE_CHARS ? startOf(start, HEADLINE_CHARS) : start,
    body: trimmed,
  };
}

/** Whether the headline is only the start of the text shown under it. */
export const repeatsBody = (mail: Pick<Mail, "report" | "text">) =>
  mail.report === null && mailHeadline(mail).body === mail.text.trim();

/** The start of a long message, cut between paragraphs where it can be. Null when it is short. */
export function mailPreview(body: string): string | null {
  if (body.length <= SHOWN_CHARS * 1.5) return null;
  const head = body.slice(0, SHOWN_CHARS);
  const cut = head.lastIndexOf("\n\n");
  return cut > SHOWN_CHARS / 2 ? head.slice(0, cut) : startOf(body, SHOWN_CHARS);
}

/** Answers the person waits for and questions stand on their own; the rest share one line. */
export function splitMails(mails: ReadonlyArray<Mail>): {
  readonly own: ReadonlyArray<Mail>;
  readonly quiet: ReadonlyArray<Mail>;
} {
  const standsAlone = (mail: Mail) => mail.personWaits || mail.report?.kind === "question";
  return {
    own: mails.filter(standsAlone),
    quiet: mails.filter((mail) => !standsAlone(mail)),
  };
}

export const mailChats = (mails: ReadonlyArray<Mail>) =>
  new Set(mails.map(({ environmentId, threadId }) => `${environmentId}:${threadId}`)).size;
