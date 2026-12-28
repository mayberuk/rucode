import type { WakeDigest, WakeItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const RULE_MAX_CHARS = 1500;
const MESSAGE_MAX_CHARS = 12000;
const DIGEST_MAX_CHARS = 16000;
const TITLE_MAX = 80;
const WAITING_MESSAGE_MAX = 400;

const clock = (iso: string) =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (time) => `${DateTime.formatIso(time).slice(11, 16)}Z`,
  });

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const keyOf = (item: WakeItem) => `${item.ruleId}\u0000${item.threadId ?? ""}`;

export const PERSON_DECISION = "person-decision";

/** Every fact of these kinds is about another decision or part, so none may stand in for the rest. */
const OWN_LINE_KINDS: ReadonlySet<string> = new Set([
  "dispatch-decision",
  PERSON_DECISION,
  "gate-failing",
  "part-not-started",
  "driver-plan",
]);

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
  const header = (count: number) =>
    `RuCode coordinator wake: ${count} items since ${clock(since)} (${reason})`;
  const { shown, later } = fitRules(rules, header(merged.length).length);
  const blocks: string[] = [];
  let totalLength = rules.length === 0 ? header(merged.length).length : RULE_MAX_CHARS;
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
  const lines = [header(rules.length + blocks.length), ...shown.map(lineOf)];
  if (later.length > 0) lines.push(laterLine(later.length));
  return {
    text: lines.join("\n") + blocks.join(""),
    delivered: [...shown, ...messages.slice(0, blocks.length)],
    remaining: [...later, ...messages.slice(blocks.length)],
  };
}

/** What a turn that is not the wake itself is told about the batch, newest first. */
export function renderWaiting(items: ReadonlyArray<WakeItem>) {
  const merged = mergeWakeItems(items);
  const newest = merged.toSorted((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  return [
    `Waiting for your next wake, which brings them in full: ${merged.length} items, newest first.`,
    ...newest.map((item) =>
      item.message === undefined
        ? lineOf(item)
        : `- From ${truncate(oneLine(item.message.senderTitle), TITLE_MAX)}: ${truncate(oneLine(item.message.text), WAITING_MESSAGE_MAX)} [${item.ruleId}; ${item.source} at ${clock(item.observedAt)}]`,
    ),
  ].join("\n");
}

const laterLine = (count: number) => `- ${count} more items in the next wake`;

/** The lines that do not fit wait for the next wake. One always goes out, so the waiting ends. */
function fitRules(rules: ReadonlyArray<WakeItem>, headerLength: number) {
  const lengthOf = (items: ReadonlyArray<WakeItem>) =>
    items.reduce((length, item) => length + 1 + lineOf(item).length, headerLength);
  if (lengthOf(rules) <= RULE_MAX_CHARS) return { shown: rules, later: [] };
  const forPerson = (item: WakeItem) => item.fact.kind === PERSON_DECISION;
  const ordered = [...rules.filter(forPerson), ...rules.filter((item) => !forPerson(item))];
  const room = RULE_MAX_CHARS - 1 - laterLine(rules.length).length;
  let count = 1;
  while (lengthOf(ordered.slice(0, count + 1)) <= room) count += 1;
  return { shown: ordered.slice(0, count), later: ordered.slice(count) };
}
