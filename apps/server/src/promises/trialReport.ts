import type { ListEvent } from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const date = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const stamp = (at: string) => day.format(Date.parse(at)) + " " + time.format(Date.parse(at));
const single = (s: string) => s.replace(/\s+/gu, " ").trim();
function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return (
    [Math.floor(seconds / 3600) + "h", (Math.floor(seconds / 60) % 60) + "m", (seconds % 60) + "s"]
      .filter((part) => !part.startsWith("0"))
      .join(" ") || "0s"
  );
}

export function trialReport(
  events: ReadonlyArray<ListEvent>,
  days: { readonly from: string; readonly to: string },
): string {
  const from = Date.parse(days.from);
  const to = Date.parse(days.to);
  const summaries = new Map<
    string,
    { day: string; messages: number; warnings: number; cut: number }
  >();
  const outages = new Map<string, Extract<ListEvent, { type: "outage" }>>();
  const warnings: Extract<ListEvent, { type: "warning" }>[] = [];
  const recorded: Extract<ListEvent, { type: "recorded" }>[] = [];
  const zone = DateTime.zoneMakeLocal();
  if (Number.isFinite(from) && Number.isFinite(to)) {
    let start = DateTime.startOf(DateTime.makeZonedUnsafe(from, { timeZone: zone }), "day");
    while (DateTime.toEpochMillis(start) <= to && summaries.size < 80) {
      const ms = DateTime.toEpochMillis(start);
      summaries.set(date.format(ms), { day: day.format(ms), messages: 0, warnings: 0, cut: 0 });
      start = DateTime.add(start, { days: 1 });
    }
  }
  for (const e of events) {
    if (e.type === "outage") {
      const key = JSON.stringify([e.environmentId, e.source, e.startedAt]);
      if (e.endedAt || !outages.has(key)) outages.set(key, e);
      continue;
    }
    const at = Date.parse(e.at);
    if (!(at >= from && at <= to)) continue;
    const summary = summaries.get(date.format(at));
    if (!summary) continue;
    if (e.type === "warning") {
      summary.messages++;
      summary.warnings += e.items.length;
      warnings.push(e);
    } else if (e.type === "cut") summary.cut += e.leftOut;
    else recorded.push(e);
  }
  const lines = ["# List of promises"];
  for (const s of summaries.values()) {
    lines.push(
      `- ${s.day}: ${s.messages}/10 messages, ${s.warnings} warning${s.warnings === 1 ? "" : "s"}. ${s.cut ? `List cut (${s.cut} left out).` : "No cuts."}`,
    );
  }
  const lost = new Map<string, number>();
  for (const e of outages.values()) {
    const elapsed =
      Math.min(to, e.endedAt ? Date.parse(e.endedAt) : to) -
      Math.max(from, Date.parse(e.startedAt));
    const name = single(e.environmentId + ", " + e.source);
    if (elapsed > 0) lost.set(name, (lost.get(name) ?? 0) + elapsed);
  }
  for (const [name, ms] of lost) lines.push(`- ${name}: ${duration(ms)} unreadable.`);
  lines.push("## Warnings");
  recorded.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const row of warnings.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    for (const { line, quietSince, piece } of row.items) {
      if (!piece) continue;
      const next = recorded.find(
        (r) =>
          Date.parse(r.at) > Date.parse(row.at) &&
          r.piece.environmentId === piece.environmentId &&
          r.piece.initiative === piece.initiative &&
          r.piece.part === piece.part,
      );
      const after = next ? single(next.what) + " " + stamp(next.at) : "nothing yet";
      const subject = single(line)
        .replace(/, nothing recorded since \d\d:\d\d\..*$/u, "")
        .replace(/\.$/u, "");
      lines.push(
        `- ${subject}, quiet since ${stamp(quietSince)}, ${row.to ? "told" : "would have told"} Chief ${stamp(row.at)}. Next: ${after}.`,
      );
    }
  }
  if (lines.length > 78) lines.splice(77, lines.length - 77, `${lines.length - 77} more.`);
  return [...lines, "## Wrong lines", "- "].join("\n");
}
