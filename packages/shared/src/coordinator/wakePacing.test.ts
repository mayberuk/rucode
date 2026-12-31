// oxlint-disable effecttsgo/global-date -- Tests build the Date values the pure rules take as their clock.
import type { CacheWindow } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { nextFlushAt } from "./wakePacing.ts";

const now = new Date("2026-12-13T10:00:00.000Z");
const after = (seconds: number) => new Date(now.getTime() + seconds * 1000);

const window = (windowSeconds: 300 | 3600, lapsesInSeconds: number | null): CacheWindow => ({
  windowSeconds,
  lastModelCallAt: "2026-12-13T09:30:00.000Z",
  lapsesAt: lapsesInSeconds === null ? null : after(lapsesInSeconds).toISOString(),
});

describe("nextFlushAt", () => {
  it("is null for an empty batch, urgent or not", () => {
    expect(nextFlushAt({ pending: 0, urgent: false, window: window(3600, 1800), now })).toBeNull();
    expect(nextFlushAt({ pending: 0, urgent: true, window: window(3600, 1800), now })).toBeNull();
  });

  it("is now for an urgent batch, however far the window lapses", () => {
    expect(nextFlushAt({ pending: 2, urgent: true, window: window(3600, 3000), now })).toEqual(now);
  });

  it("flushes 60 seconds before a 1-hour window lapses", () => {
    expect(nextFlushAt({ pending: 1, urgent: false, window: window(3600, 1800), now })).toEqual(
      after(1740),
    );
  });

  it("flushes 30 seconds before a 5-minute window lapses", () => {
    expect(nextFlushAt({ pending: 1, urgent: false, window: window(300, 1800), now })).toEqual(
      after(1770),
    );
  });

  it.each([
    ["1-hour window lapsing in 30 s, so its flush time passed 30 s ago", 3600, 30],
    ["5-minute window already lapsed", 300, -120],
    ["1-hour window whose flush time is exactly now", 3600, 60],
    ["5-minute window whose flush time is exactly now", 300, 30],
  ] as const)("is now for a %s", (_label, windowSeconds, lapsesInSeconds) => {
    expect(
      nextFlushAt({
        pending: 3,
        urgent: false,
        window: window(windowSeconds, lapsesInSeconds),
        now,
      }),
    ).toEqual(now);
  });

  it("does not flush early: one second before the 1-hour margin is still ahead of now", () => {
    expect(nextFlushAt({ pending: 1, urgent: false, window: window(3600, 61), now })).toEqual(
      after(1),
    );
  });

  it("is now when no lapse time is known, since there is no cache left to protect", () => {
    expect(nextFlushAt({ pending: 1, urgent: false, window: window(300, null), now })).toEqual(now);
  });
});
