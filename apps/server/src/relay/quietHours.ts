import type { ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

type QuietHoursSettings = Pick<
  ServerSettings,
  "phoneQuietHoursEnabled" | "phoneQuietHoursFrom" | "phoneQuietHoursTo"
>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** How long the relay holds a completion before it alerts, in case the run continues. */
export const COMPLETION_CONFIRM_MS = 5_000;

const wallTime = (atMs: number, timeZone: DateTime.TimeZone) =>
  atMs + DateTime.zonedOffset(DateTime.makeZonedUnsafe(atMs, { timeZone }));

const timeOfDayMs = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  return (hours * 60 + minutes) * MINUTE_MS;
};

/** The first moment whose wall time is at or after `wallMs`, on days the clock changes too. */
function firstMomentAt(wallMs: number, timeZone: DateTime.TimeZone): number {
  const atMs = DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(wallMs, { timeZone, adjustForTimeZone: true }),
  );
  const skippedMs = wallTime(atMs, timeZone) - wallMs;
  if (skippedMs === 0) return atMs;
  // The clock skips this wall time and `atMs` lies past the jump, so search for the jump itself.
  let before = atMs - skippedMs;
  let after = atMs;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (wallTime(middle, timeZone) < wallMs) before = middle;
    else after = middle;
  }
  return after;
}

/** Whether phone alerts are held at `nowMs`, and when that next changes (Infinity for never). */
export function quietWindow(
  settings: QuietHoursSettings,
  nowMs: number,
  timeZone: DateTime.TimeZone,
): { quiet: boolean; changesAtMs: number } {
  const from = timeOfDayMs(settings.phoneQuietHoursFrom);
  const to = timeOfDayMs(settings.phoneQuietHoursTo);
  if (settings.phoneQuietHoursEnabled && from !== to) {
    const today = Math.floor(wallTime(nowMs, timeZone) / DAY_MS) * DAY_MS;
    // Yesterday's window can still be open. Tomorrow's can be skipped whole by a clock change.
    for (const day of [-1, 0, 1, 2]) {
      const start = today + day * DAY_MS + from;
      const startsAt = firstMomentAt(start, timeZone);
      const endsAt = firstMomentAt(start - from + to + (to < from ? DAY_MS : 0), timeZone);
      if (nowMs >= endsAt || startsAt >= endsAt) continue;
      return nowMs >= startsAt
        ? { quiet: true, changesAtMs: endsAt }
        : { quiet: false, changesAtMs: startsAt };
    }
  }
  return { quiet: false, changesAtMs: Number.POSITIVE_INFINITY };
}

/**
 * Whether a run that completed at `completedAtMs` stays unannounced. A completion alerts only after
 * its confirmation, so one that ends just before quiet hours is held back as well.
 */
export function finishedInQuietHours(
  settings: QuietHoursSettings,
  completedAtMs: number,
  timeZone: DateTime.TimeZone,
): boolean {
  return (
    quietWindow(settings, completedAtMs, timeZone).quiet ||
    quietWindow(settings, completedAtMs + COMPLETION_CONFIRM_MS, timeZone).quiet
  );
}
