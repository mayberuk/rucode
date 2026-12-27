import { AccountKey, type UsageAccountReading } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { fitCanvasView, fiveHourMeter } from "./accountsCanvas.logic";

const NOW = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const HOUR = 3_600_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

describe("fit", () => {
  const bounds = { x: 0, y: 0, width: 576, height: 478 };

  it("enlarges a small fleet no further than the map does, centred", () => {
    const view = fitCanvasView(bounds, { width: 1000, height: 700 });
    expect(view.scale).toBe(1.15);
    expect(view.x).toBeCloseTo((1000 - 576 * 1.15) / 2);
    expect(view.y).toBeCloseTo((700 - 478 * 1.15) / 2);
  });

  it("stops at 0.75 in a small window and centres cards that do not start at the origin", () => {
    const view = fitCanvasView({ ...bounds, x: -100, y: 50 }, { width: 400, height: 300 });
    expect(view.scale).toBe(0.75);
    expect(view.x).toBeCloseTo((400 - 576 * 0.75) / 2 + 100 * 0.75);
    expect(view.y).toBeCloseTo((300 - 478 * 0.75) / 2 - 50 * 0.75);
  });
});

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
    expect(fiveHourMeter(reading(22), NOW)).toEqual({ leftPercent: 78 });
  });

  it("reads a window whose reset has passed as full", () => {
    expect(fiveHourMeter(reading(97, at(-60_000)), NOW)).toEqual({ leftPercent: 100 });
  });

  it("has no meter without a 5-hour reading", () => {
    expect(fiveHourMeter(null, NOW)).toBeNull();
    expect(fiveHourMeter({ ...reading(10), windows: [] }, NOW)).toBeNull();
  });
});
