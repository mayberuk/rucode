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

/** Every fact of these kinds is about another decision or part, so none may stand in for the rest. */
const OWN_LINE_KINDS: ReadonlySet<string> = new Set(["dispatch-decision", "gate-failing"]);

export function mergeWakeItems(items: ReadonlyArray<WakeItem>): ReadonlyArray<WakeItem> {
  const merged = new Map<string, WakeItem>();
  const messages: WakeItem[] = [];
  for (const item of items) {
    if (item.ruleId === "agent-message") {
      messages.push(item);
      continue;
    }
    const key = OWN_LINE_KINDS.has(item.fact.kind) ? `${merged.size}` : keyOf(item);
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
) {
  const merged = mergeWakeItems(items);
  const rules = merged.filter((item) => item.message === undefined);
  const messages = merged.filter((item) => item.message !== undefined);
  const lines = rules.map(lineOf);
  const header = (count: number) =>
    `RuCode coordinator wake: ${count} items since ${clock(since)} (${reason})`;
  const blocks: string[] = [];
  let totalLength = lines.length === 0 ? header(merged.length).length : RULE_MAX_CHARS;
  let bodyLength = 0;
  for (const { message } of messages) {
    if (message === undefined) break;
    const { senderTitle, senderThreadId, environmentLabel, text } = message;
    const title = truncate(oneLine(senderTitle), TITLE_MAX);
    const thread = senderThreadId === null ? "" : ` (${truncate(oneLine(senderThreadId), 1000)})`;
    const from = `\n\nFrom ${title}${thread} · ${truncate(oneLine(environmentLabel), TITLE_MAX)}\n`;
    const omitted = message.omittedCharacters ?? 0;
    const tail =
      omitted > 0 ? `\n[${omitted} more characters, read the sender with t3_thread_read]` : "";
    const block = from + text + tail;
    if (
      bodyLength + text.length > MESSAGE_MAX_CHARS ||
      totalLength + block.length > DIGEST_MAX_CHARS
    ) {
      break;
    }
    blocks.push(block);
    bodyLength += text.length;
    totalLength += block.length;
  }
  const delivered = [...rules, ...messages.slice(0, blocks.length)];
  return {
    text: renderRules(header(delivered.length), lines) + blocks.join(""),
    delivered,
    remaining: messages.slice(blocks.length),
  };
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
