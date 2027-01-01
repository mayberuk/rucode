import { describe, expect, it } from "vite-plus/test";

import { noteDayKey } from "./noteGrouping.logic";

describe("noteDayKey", () => {
  it.each([
    { timeZone: "UTC", expected: "2026-01-02" },
    { timeZone: "America/Los_Angeles", expected: "2026-01-01" },
  ])("returns the zero-padded local day in $timeZone", ({ timeZone, expected }) => {
    expect(noteDayKey("2026-01-02T02:30:00Z", timeZone)).toBe(expected);
  });

  it("keeps four year digits when the formatter returns a short year", () => {
    expect(noteDayKey("0099-01-02T02:30:00Z", "UTC")).toBe("0099-01-02");
  });

  it.each(["", "invalid date"])(
    "rejects %j as a timestamp instead of inventing a day",
    (createdAt) => {
      expect(() => noteDayKey(createdAt, "UTC")).toThrow(RangeError);
    },
  );

  it("rejects an invalid time zone instead of using UTC", () => {
    expect(() => noteDayKey("2026-07-18T12:00:00Z", "Invalid/Zone")).toThrow(RangeError);
  });
});
