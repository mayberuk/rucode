import type { WakeDigest, WakeItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const DIGEST_MAX_CHARS = 1500;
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

/** One item per rule and thread, counting every fire and showing the newest one's fact. */
export function mergeWakeItems(items: ReadonlyArray<WakeItem>): ReadonlyArray<WakeItem> {
  const merged = new Map<string, WakeItem>();
  for (const item of items) {
    const key = keyOf(item);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, item);
      continue;
    }
    const newest = Date.parse(item.observedAt) >= Date.parse(existing.observedAt) ? item : existing;
    merged.set(key, { ...newest, count: existing.count + item.count });
  }
  return [...merged.values()];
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
  const lines = merged.map(lineOf);
  const full = [header, ...lines].join("\n");
  if (full.length <= DIGEST_MAX_CHARS) return full;

  const kept: Array<string> = [header];
  let length = header.length;
  for (const [index, line] of lines.entries()) {
    const overflow = `- ${lines.length - index - 1} more items not shown`;
    if (length + 1 + line.length + 1 + overflow.length > DIGEST_MAX_CHARS) {
      kept.push(`- ${lines.length - index} more items not shown`);
      break;
    }
    kept.push(line);
    length += 1 + line.length;
  }
  return kept.join("\n");
}
