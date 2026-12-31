import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ListEvent } from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { trialReport } from "./trialReport.ts";

const local = (day: number, hour: number) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const days = { from: local(26, 0), to: local(27, 23) };
const environmentId = EnvironmentId.make("work");
const piece = { environmentId, initiative: "review", part: "desk" };
const item = {
  key: "desk",
  piece,
  quietSince: local(26, 8),
  dueAt: local(26, 10),
  line: "Desk",
  nth: 1,
} as const;
const warning = {
  type: "warning",
  at: local(26, 10),
  items: [item, { ...item, key: "b", line: "Layout", piece: { ...piece, part: "layout" } }],
} as const;
const outage = {
  type: "outage",
  source: "feed",
  environmentId,
  startedAt: local(26, 9),
  endedAt: null,
  why: "offline",
} as const;

it("reports each day, counts messages separately from pieces and matches only the next fact", () => {
  const events: ListEvent[] = [
    { ...warning, at: local(25, 12) },
    warning,
    outage,
    { ...outage, endedAt: local(26, 11) },
    { type: "cut", at: local(26, 10), shown: 15, leftOut: 3 },
    { type: "recorded", piece, at: local(26, 14), what: "later" },
    { type: "recorded", piece, at: local(26, 10), what: "equal" },
    { type: "recorded", piece, at: local(26, 11), what: "gate passed" },
    { ...warning, at: local(27, 10), to: ThreadId.make("chief"), items: [item] },
  ];
  expect(trialReport(events, days)).toBe(
    [
      "# List of promises",
      "- Dec 26: 1/10 messages, 2 warnings. List cut (3 left out).",
      "- Dec 27: 1/10 messages, 1 warning. No cuts.",
      "- work, feed: 2h unreadable.",
      "## Warnings",
      "- Desk, quiet since Dec 26 08:00, would have told Chief Dec 26 10:00. Next: gate passed Dec 26 11:00.",
      "- Layout, quiet since Dec 26 08:00, would have told Chief Dec 26 10:00. Next: nothing yet.",
      "- Desk, quiet since Dec 26 08:00, told Chief Dec 27 10:00. Next: nothing yet.",
      "## Wrong lines",
      "- ",
    ].join("\n"),
  );
});

it("bounds long reports, keeps days without messages and clips an ongoing outage to the interval", () => {
  const report = trialReport(
    [
      { ...outage, startedAt: local(25, 1) },
      {
        ...warning,
        items: Array.from({ length: 100 }, (_, n) => ({
          ...item,
          line: "multi\nline",
          piece: { ...piece, part: String(n) },
        })),
      },
    ],
    days,
  );
  expect(report.split("\n")).toHaveLength(80);
  expect(report).toContain("Dec 27: 0/10 messages, 0 warnings. No cuts.");
  expect(report).toContain("work, feed: 47h unreadable.");
  expect(report).toContain("28 more.");
  expect(report.endsWith("## Wrong lines\n- ")).toBe(true);
});
