import type { WakeDigest, WakeItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const RULE_MAX_CHARS = 1500;
const MESSAGE_MAX_CHARS = 12000;
const DIGEST_MAX_CHARS = 16000;
const TITLE_MAX = 80;

const clock = (iso: string) =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (time) => `${DateTime.formatIso(time).slice(11, 16)}Z`,
  });

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const keyOf = (item: WakeItem) => `${item.ruleId}\u0000${item.threadId ?? ""}`;

export function mergeWakeItems(items: ReadonlyArray<WakeItem>): ReadonlyArray<WakeItem> {
  const merged = new Map<string, WakeItem>();
  const messages: WakeItem[] = [];
  for (const item of items) {
    if (item.ruleId === "agent-message") {
      messages.push(item);
      continue;
    }
    const key = keyOf(item);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, item);
      continue;
    }
    const newest = Date.parse(item.observedAt) >= Date.parse(existing.observedAt) ? item : existing;
    merged.set(key, { ...newest, count: existing.count + item.count });
  }
  return [...merged.values(), ...messages];
}

const lineOf = (item: WakeItem) => {
  const subject = truncate(oneLine(item.threadTitle ?? item.threadId ?? "host"), TITLE_MAX);
  const times = item.count > 1 ? ` (${item.count} times)` : "";
  return `- ${subject}: ${oneLine(item.fact.text)}${times} [${item.ruleId}; ${item.source} at ${clock(item.observedAt)}]`;
};

export function renderDigest(
  items: ReadonlyArray<WakeItem>,
  since: string,
  reason: WakeDigest["reason"],
): string {
  const merged = mergeWakeItems(items);
  const header = `RuCode coordinator wake: ${merged.length} items since ${clock(since)} (${reason})`;
  const lines = merged.filter((item) => item.message === undefined).map(lineOf);
  let digest = renderRules(header, lines);
  let remaining = MESSAGE_MAX_CHARS;
  for (const { message } of merged) {
    if (message === undefined) continue;
    const { senderTitle, senderThreadId, environmentLabel, text } = message;
    const title = truncate(oneLine(senderTitle), TITLE_MAX);
    const thread = senderThreadId === null ? "" : ` (${oneLine(senderThreadId)})`;
    const from = `\n\nFrom ${title}${thread} · ${oneLine(environmentLabel)}\n`;
    const shown = text.slice(0, remaining);
    const omitted = (message.omittedCharacters ?? 0) + text.length - shown.length;
    const tail =
      omitted > 0 ? `\n[${omitted} more characters, read the sender with t3_thread_read]` : "";
    if (digest.length + from.length + shown.length + tail.length > DIGEST_MAX_CHARS - 100) {
      digest += "\n[More agent messages in the wake record]";
      break;
    }
    digest += from + shown + tail;
    remaining -= shown.length;
  }
  return digest;
}

function renderRules(header: string, lines: ReadonlyArray<string>) {
  const full = [header, ...lines].join("\n");
  if (full.length <= RULE_MAX_CHARS) return full;

  const kept: Array<string> = [header];
  let length = header.length;
  for (const [index, line] of lines.entries()) {
    const overflow = `- ${lines.length - index - 1} more items not shown`;
    if (length + 1 + line.length + 1 + overflow.length > RULE_MAX_CHARS) {
      kept.push(`- ${lines.length - index} more items not shown`);
      break;
    }
    kept.push(line);
    length += 1 + line.length;
  }
  return kept.join("\n");
}
