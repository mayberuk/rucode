import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";

export function canvasCurve(x1: number, y1: number, x2: number, y2: number): string {
  const direction = x2 >= x1 ? 1 : -1;
  const reach = Math.max(40, Math.abs(x2 - x1) / 2) * direction;
  return `M${x1} ${y1}C${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}`;
}

/** The 5-hour window as an account's meter shows it; a reading from before its reset is full. */
export function fiveHourMeter(reading: UsageAccountReading | null, now: DateTime.Utc) {
  const window = reading?.windows.find((entry) => entry.kind === "session");
  if (window === undefined) return null;
  const reset =
    window.resetsAt !== null &&
    DateTime.toEpochMillis(window.resetsAt) <= DateTime.toEpochMillis(now);
  return reset
    ? { leftPercent: 100, resetsAt: null }
    : {
        leftPercent: Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent))),
        resetsAt: window.resetsAt,
      };
}
