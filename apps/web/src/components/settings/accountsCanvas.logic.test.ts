import { AccountKey } from "@t3tools/contracts/accounts";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { fiveHourMeter } from "./accountsCanvas.logic";

const NOW = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const HOUR = 3_600_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

describe("5-hour meter", () => {
  const reading = (usedPercent: number, resetsAt = at(HOUR)): UsageAccountReading => ({
    accountKey: AccountKey.make("claudeAgent:1111111111111111:none"),
    providerInstanceIds: [],
    windows: [
      {
        windowId: "five_hour",
        kind: "session",
        label: "5-hour",
        usedPercent,
        resetsAt,
        windowDurationMins: 300,
        observedAt: NOW,
        stale: false,
        pointsPerHour: null,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
      },
    ],
    limitedUntil: null,
    activeSessions: 0,
    lastReadingAt: NOW,
  });

  it("reads the share of the window that is left", () => {
    expect(fiveHourMeter(reading(22), NOW)).toEqual({ leftPercent: 78, resetsAt: at(HOUR) });
  });

  it("reads a window whose reset has passed as full", () => {
    expect(fiveHourMeter(reading(97, at(-60_000)), NOW)).toEqual({
      leftPercent: 100,
      resetsAt: null,
    });
  });

  it("has no meter without a 5-hour reading", () => {
    expect(fiveHourMeter(null, NOW)).toBeNull();
    expect(fiveHourMeter({ ...reading(10), windows: [] }, NOW)).toBeNull();
  });
});
