import { describe, expect, it } from "vite-plus/test";

import * as DateTime from "effect/DateTime";

import {
  formatAccountTime,
  formatDayAwareTimestamp,
  formatUpcomingTimestamp,
} from "./timestampFormat";

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

describe("the time an account is back or resets", () => {
  const now = new Date(2026, 6, 1, 8, 0);

  it.each([
    ["today", 1, /^9:44\sAM$/],
    ["tomorrow", 2, /^Thu 9:44\sAM$/],
    ["six days away", 7, /^Tue 9:44\sAM$/],
    ["a week away", 8, /^(7\/8|Jul 8),? 9:44\sAM$/],
  ] as const)("%s", (_, day, expected) => {
    const at = DateTime.makeUnsafe(new Date(2026, 6, day, 9, 44));
    expect(formatAccountTime(at, "12-hour", now.getTime())).toMatch(expected);
  });
});
