import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AgentReport, ChiefHeldMessage, ChiefMailReport } from "@t3tools/contracts/chief";
import {
  COORDINATOR_CONTEXT_MAX_BYTES,
  byteLength,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { type Mail, renderMail } from "@t3tools/shared/chief/mail";

const INLINE_DETAIL_CHARS = 2_000;
const RIDE_INTRO = "Another chat sent this, not the person. It came along with this turn.\n";

/** Minutes a message may wait: replayed on a real day, these gave the fewest turns without a late answer. */
export function holdMinutes(
  report: Pick<AgentReport, "kind" | "stopped"> | undefined,
  awaited: ChiefHeldMessage["awaited"],
  urgent = false,
): number {
  if (urgent) return 1;
  if (report?.kind === "question" && report.stopped !== undefined) return 1;
  if (awaited === "person") return 5;
  if (report === undefined || report.kind === "question" || awaited === "chief") return 10;
  return 60;
}

const urgency = ({ report, awaited, urgent }: ChiefHeldMessage) =>
  holdMinutes(report, awaited, urgent);

/** Most urgent chat first, and each chat's own messages in the order it sent them. */
export function byUrgency<Row extends { readonly body: ChiefHeldMessage }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  const chat = ({ body }: Row) => `${body.environmentId}:${body.threadId}`;
  const most = new Map<string, number>();
  for (const row of rows)
    most.set(chat(row), Math.min(most.get(chat(row)) ?? Infinity, urgency(row.body)));
  return rows.toSorted(
    (a, b) => most.get(chat(a))! - most.get(chat(b))! || a.body.seq - b.body.seq,
  );
}

/** The report as it is kept with its message: short details in full, the rest by name and size. */
export function mailReport({ details = [], ...fields }: AgentReport, seq: number): ChiefMailReport {
  let inline = 0;
  return {
    ...fields,
    details: details.map(({ title, text }, index) => {
      const fits = inline + text.length <= INLINE_DETAIL_CHARS;
      if (fits) inline += text.length;
      return { id: `${seq}-${index + 1}`, title, size: text.length, ...(fits ? { text } : {}) };
    }),
  };
}

export const mainTextId = (seq: number) => `${seq}-0`;

export function mailOf(
  message: ChiefHeldMessage,
  stopped: boolean,
  here: EnvironmentId | null,
): Mail {
  const { details = [], ...report } = message.report ?? {};
  return {
    chat: message.title,
    environment: message.environmentLabel,
    threadId: message.threadId,
    environmentId: message.environmentId === here ? null : message.environmentId,
    at: `${message.at.slice(0, 16)}Z`,
    stopped,
    personWaits: message.awaited === "person",
    report: message.report === undefined ? null : (report as Mail["report"]),
    text: message.text,
    details,
  };
}

interface Kept {
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

/**
 * One message as a turn's context entry, which a provider cuts past a fixed size. What does not
 * fit is named instead, and `kept` holds what those names must open. Null when nothing fits.
 */
export function rideText(
  message: ChiefHeldMessage,
  stopped: boolean,
  here: EnvironmentId,
): { readonly text: string; readonly kept: ReadonlyArray<Kept> } | null {
  const mail = mailOf(message, stopped, here);
  const fitted = (candidate: Mail) => {
    const whole = RIDE_INTRO + renderMail(candidate);
    // A replaced angle bracket takes more bytes than the bracket did.
    const clean = whole.replaceAll(/[<>]/g, "‹");
    return byteLength(clean) <= COORDINATOR_CONTEXT_MAX_BYTES
      ? coordinatorContextText(whole)
      : null;
  };
  const whole = fitted(mail);
  if (whole !== null) return { text: whole, kept: [] };

  const details = message.report?.details ?? [];
  const named = details.map(({ id, title, size }) => ({ id, title, size }));
  const kept = details.flatMap(({ id, title, text }) =>
    text === undefined ? [] : [{ id, title, text }],
  );
  const short = fitted({ ...mail, details: named });
  if (short !== null) return { text: short, kept };

  const main = { id: mainTextId(message.seq), title: "Full message", text: message.text };
  const cut = (length: number) =>
    fitted({
      ...mail,
      text: `${message.text.slice(0, length).toWellFormed()}…`,
      details: [{ id: main.id, title: main.title, size: main.text.length }, ...named],
    });
  let low = 0;
  let high = Math.min(message.text.length, COORDINATOR_CONTEXT_MAX_BYTES);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (cut(middle) === null) high = middle - 1;
    else low = middle;
  }
  const text = low === 0 ? null : cut(low);
  return text === null ? null : { text, kept: [main, ...kept] };
}
